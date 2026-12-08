import crypto from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../../config/db.js";
import { appUrl, env } from "../../config/env.js";
import type { AuthUser } from "../../types/express.js";
import { audit } from "../../utils/audit.js";
import { AppError, badRequest, conflict, forbidden, notFound } from "../../utils/errors.js";
import { alertManagersForLowStock } from "../inventory/low-stock-alerts.js";
import { applyStockChange, lockStock, releaseReservation, reserveStock, settleReservedSale, type LowStockEvent } from "../inventory/stock.service.js";
import { afterSaleCompleted } from "../receipts/receipts.service.js";
import type { CreateSaleInput } from "../sales/sales.schemas.js";
import { assertSellerBranch, buildQuote, findExistingByRequest, isRequestIdClash, saleData, saleInclude, saleNumberFor, upsertCustomer, type FullSale } from "../sales/sales.service.js";
import { refreshSmsStatus } from "../sms/sms.service.js";
import { setMockAutoResolver } from "./mock.provider.js";
import { consumeOtpToken } from "./otp.service.js";
import { getPaymentProvider } from "./provider.factory.js";
import { ProviderError, type StatusResult } from "./provider.js";

const D = Prisma.Decimal;
/** Minutes a pending electronic payment may stay open before an "Unpaid" status check expires it. */
export const EXPIRE_MIN = { MOBILE_MONEY: 5, CARD: 15 } as const;
/** Hubtel asks merchants to status-check only after 5 minutes without a callback. */
export const STATUS_CHECK_AFTER_MIN = 5;

export const newReference = () => `KP${crypto.randomBytes(12).toString("hex")}`; // 26 chars; Hubtel allows 32-36
export const newCallbackToken = () => crypto.randomBytes(24).toString("base64url");

type ElectronicInput = CreateSaleInput & { payment: { method: "MOBILE_MONEY" | "CARD" } };

/**
 * Mobile Money / Card checkout. The sale is saved as PENDING_PAYMENT and the stock is RESERVED, not deducted.
 * Stock is deducted and the receipt issued only when the provider confirms the payment (see applyPaid).
 */
export async function createPendingSale(seller: AuthUser, input: ElectronicInput) {
  const prior = await findExistingByRequest(seller, input.clientRequestId);
  if (prior) return { sale: prior, duplicate: true };

  const provider = getPaymentProvider();
  const pay = input.payment as Extract<CreateSaleInput["payment"], { method: "MOBILE_MONEY" | "CARD" }>;
  const payerPhone = pay.method === "MOBILE_MONEY" ? pay.phone : null;
  const customerPhone = input.customerPhone ?? payerPhone;

  let created: FullSale;
  try {
    created = await prisma.$transaction(async tx => {
      const branch = await assertSellerBranch(tx, seller);
      const q = await buildQuote(tx, input.items, input.discountRuleId);
      if (q.totals.total.lte(0)) throw badRequest("Electronic payments need a total above GHS 0.00. Use cash for free orders.");
      if (pay.method === "MOBILE_MONEY") await consumeOtpToken(tx, pay.phone, pay.otpToken);

      const customerId = await upsertCustomer(tx, customerPhone);
      const sale = await tx.sale.create({ data: {
        clientRequestId: input.clientRequestId, branchId: branch.id, sellerId: seller.id, customerId, customerPhone,
        ...saleData(q), status: "PENDING_PAYMENT",
        payments: { create: {
          method: pay.method, status: "PENDING", amount: q.totals.total, reference: newReference(), callbackToken: newCallbackToken(),
          providerName: provider.name, payerPhone, momoChannel: pay.method === "MOBILE_MONEY" ? pay.channel : null,
        } },
      }});
      await tx.sale.update({ where: { id: sale.id }, data: { saleNumber: saleNumberFor(branch.code, sale.id) } });

      for (const line of [...q.lines].sort((a, b) => a.productId - b.productId)) {
        try { await reserveStock(tx, { branchId: branch.id, productId: line.productId, quantity: line.quantity }); }
        catch (e) {
          if (e instanceof AppError && e.status === 409) throw conflict(`${line.name}: ${e.message}`);
          throw e;
        }
      }
      return tx.sale.findUniqueOrThrow({ where: { id: sale.id }, include: saleInclude });
    }, { timeout: 20_000 });
  } catch (e) {
    if (isRequestIdClash(e)) {
      const again = await findExistingByRequest(seller, input.clientRequestId);
      if (again) return { sale: again, duplicate: true };
    }
    throw e;
  }

  await startProviderRequest(created); // outside the transaction: never hold DB locks while calling a network service
  const fresh = await prisma.sale.findUniqueOrThrow({ where: { id: created.id }, include: saleInclude });
  const p = fresh.payments[0]!;
  if (p.status === "FAILED") throw new AppError(402, "PAYMENT_REJECTED", p.failureReason ?? "The payment was not accepted.");
  return { sale: fresh, duplicate: false };
}

async function startProviderRequest(sale: FullSale) {
  const payment = sale.payments[0]!;
  const provider = getPaymentProvider();
  const callbackUrl = `${env.PUBLIC_API_URL}/api/payments/hubtel/callback/${payment.callbackToken}`;
  const amount = payment.amount.toFixed(2);
  try {
    if (payment.method === "MOBILE_MONEY") {
      const r = await provider.receiveMoney({ reference: payment.reference!, amount, msisdn: payment.payerPhone!.replace("+", ""),
        channel: payment.momoChannel!, description: `Sale ${sale.saleNumber}`, callbackUrl });
      if (r.providerTransactionId) await prisma.payment.update({ where: { id: payment.id }, data: { providerTransactionId: r.providerTransactionId } });
    } else {
      const back = `${appUrl}/seller/pos?payment=${payment.id}`;
      const r = await provider.createCheckout({ reference: payment.reference!, amount, description: `Sale ${sale.saleNumber}`, callbackUrl, returnUrl: back, cancellationUrl: back });
      await prisma.payment.update({ where: { id: payment.id }, data: { checkoutUrl: r.checkoutUrl, providerTransactionId: r.providerTransactionId } });
    }
  } catch (e) {
    const rejected = e instanceof ProviderError && e.kind === "REJECTED";
    // A card checkout that was never created cannot be paid, so it fails now. A Mobile Money request whose outcome is
    // unknown (timeout) stays pending: the prompt may still reach the customer, and the status check decides.
    if (rejected || payment.method === "CARD") await failPayment(payment.id, e instanceof Error ? e.message : "The payment could not be started.");
    else await prisma.payment.update({ where: { id: payment.id }, data: { failureReason: "Waiting for the provider. The prompt may still arrive." } });
  }
}

/** Marks a pending payment failed/cancelled, cancels its sale and releases the reserved stock. Safe to call twice. */
export async function failPayment(paymentId: number, reason: string, status: "FAILED" | "CANCELLED" = "FAILED") {
  return prisma.$transaction(async tx => {
    const locked = await tx.$queryRaw<{ status: string }[]>(Prisma.sql`SELECT status FROM payments WHERE id = ${paymentId} FOR UPDATE`);
    if (locked[0]?.status !== "PENDING") return false;
    const payment = await tx.payment.update({ where: { id: paymentId }, data: { status, failureReason: reason.slice(0, 255) },
      include: { sale: { include: { items: true } } } });
    if (payment.sale.status === "PENDING_PAYMENT") {
      await tx.sale.update({ where: { id: payment.saleId }, data: { status: "CANCELLED" } });
      for (const i of [...payment.sale.items].sort((a, b) => a.productId - b.productId)) {
        await releaseReservation(tx, { branchId: payment.sale.branchId, productId: i.productId, quantity: i.quantity });
      }
    }
    return true;
  });
}

const parseCallback = (body: unknown) => {
  const b = (body ?? {}) as { ResponseCode?: unknown; responseCode?: unknown; Message?: unknown; Data?: { Description?: unknown } };
  const code = String(b.ResponseCode ?? b.responseCode ?? "");
  return {
    successClaimed: code === "0000",
    failed: code !== "" && code !== "0000" && code !== "0001",
    description: String(b.Data?.Description ?? b.Message ?? "").trim().slice(0, 200) || undefined,
  };
};

/**
 * The single place that decides what happened to an electronic payment.
 * A callback (or a timer, or a Manager click) only TRIGGERS this check. Success is accepted only when the provider's
 * own status API says Paid for the exact amount, so a forged or replayed callback can never complete a sale.
 */
export async function reconcilePayment(paymentId: number, opts: { callback?: unknown } = {}) {
  const payment = await prisma.payment.findUnique({ where: { id: paymentId } });
  if (!payment?.reference || (payment.method !== "MOBILE_MONEY" && payment.method !== "CARD")) return { result: "ignored" as const };
  if (payment.status === "SUCCESSFUL" || payment.status === "REFUNDED") return { result: "already-final" as const };

  const cb = parseCallback(opts.callback);
  let status: StatusResult | null = null;
  try { status = await getPaymentProvider().checkStatus(payment.reference); } catch { status = null; }
  await prisma.payment.update({ where: { id: paymentId }, data: { lastCheckedAt: new Date() } });
  if (!status) return { result: "unverified" as const }; // provider unreachable: stay pending, never guess

  if (status.state === "PAID") return { result: await applyPaid(paymentId, status) };

  if (cb.successClaimed) await audit({ action: "PAYMENT_CALLBACK_NOT_CONFIRMED", entity: "payment", entityId: paymentId, metadata: { providerState: status.state } });
  if (payment.status === "PENDING") {
    const ageMin = (Date.now() - payment.createdAt.getTime()) / 60_000;
    if (cb.failed || ageMin >= EXPIRE_MIN[payment.method]) {
      await failPayment(paymentId, cb.failed ? cb.description ?? "The payment was not approved." : "The payment was not completed in time.");
      return { result: "failed" as const };
    }
  }
  return { result: "pending" as const };
}

async function applyPaid(paymentId: number, status: StatusResult) {
  const lowStockEvents: LowStockEvent[] = [];
  const out = await prisma.$transaction(async tx => {
    const locked = await tx.$queryRaw<{ status: string }[]>(Prisma.sql`SELECT status FROM payments WHERE id = ${paymentId} FOR UPDATE`);
    if (!locked[0] || locked[0].status === "SUCCESSFUL" || locked[0].status === "REFUNDED") return { kind: "noop" as const };

    const payment = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, include: { sale: { include: { items: true } } } });
    if (status.amount === null || !new D(status.amount).equals(payment.amount)) {
      await tx.payment.update({ where: { id: paymentId }, data: {
        failureReason: `Amount mismatch: expected ${payment.amount.toFixed(2)}, provider reports ${status.amount ?? "unknown"}. Manager review needed.` } });
      return { kind: "mismatch" as const, saleId: payment.saleId };
    }

    const sale = payment.sale;
    const items = [...sale.items].sort((a, b) => a.productId - b.productId);
    let completed = false;
    if (sale.status === "PENDING_PAYMENT") {
      for (const i of items) {
        const event = await settleReservedSale(tx, { branchId: sale.branchId, productId: i.productId, quantity: i.quantity, saleId: sale.id, userId: sale.sellerId, reason: `Sale ${sale.saleNumber}` });
        if (event) lowStockEvents.push(event);
      }
      completed = true;
    } else if (sale.status === "CANCELLED") {
      // Late payment: the customer paid after the sale was cancelled or expired. Complete it only if the stock is still there.
      let ok = true;
      for (const i of items) {
        const row = await lockStock(tx, sale.branchId, i.productId);
        if (!row || row.quantity - row.reservedQty < i.quantity) { ok = false; break; }
      }
      if (ok) {
        for (const i of items) {
          const change = await applyStockChange(tx, { branchId: sale.branchId, productId: i.productId, delta: -i.quantity, type: "SALE",
            referenceType: "sale", referenceId: sale.id, userId: sale.sellerId, reason: `Sale ${sale.saleNumber} (late payment)` });
          if (change.lowStockEvent) lowStockEvents.push(change.lowStockEvent);
        }
        completed = true;
      }
    }

    await tx.payment.update({ where: { id: paymentId }, data: {
      status: "SUCCESSFUL", paidAt: new Date(), providerTransactionId: status.providerTransactionId ?? undefined, externalTransactionId: status.externalTransactionId ?? undefined,
      failureReason: completed ? null : "Payment received but the sale had been cancelled and the stock is gone. Refund the customer or re-enter the sale.",
    }});
    if (completed) {
      await tx.sale.update({ where: { id: sale.id }, data: { status: "COMPLETED", completedAt: new Date() } });
      await tx.receipt.createMany({ data: [{ saleId: sale.id, receiptNumber: `RC-${sale.saleNumber}` }], skipDuplicates: true });
    }
    return { kind: completed ? ("completed" as const) : ("flagged" as const), saleId: sale.id, sellerId: sale.sellerId };
  }, { timeout: 20_000 });

  if (out.kind === "completed") {
    void alertManagersForLowStock(lowStockEvents, out.sellerId);
    await audit({ userId: out.sellerId, action: "SALE_PAID", entity: "sale", entityId: out.saleId, metadata: { paymentId } });
    void afterSaleCompleted(out.saleId);
  } else if (out.kind === "flagged") {
    await audit({ action: "PAYMENT_RECEIVED_FOR_CANCELLED_SALE", entity: "sale", entityId: out.saleId, metadata: { paymentId } });
  } else if (out.kind === "mismatch") {
    await audit({ action: "PAYMENT_AMOUNT_MISMATCH", entity: "sale", entityId: out.saleId, metadata: { paymentId } });
  }
  return out.kind;
}

export async function cancelPayment(user: AuthUser, paymentId: number) {
  const payment = await prisma.payment.findUnique({ where: { id: paymentId }, include: { sale: true } });
  if (!payment || (user.role !== "MANAGER" && payment.sale.sellerId !== user.id)) throw notFound("Payment");
  if (payment.status !== "PENDING") throw conflict("This payment is no longer pending.");
  await failPayment(paymentId, `Cancelled by ${user.name}`, "CANCELLED");
  await audit({ userId: user.id, action: "PAYMENT_CANCELLED", entity: "payment", entityId: paymentId });
}

/** Manager-triggered check. Honours Hubtel's rule of checking only after 5 minutes (mock mode has no such rule). */
export async function manualReconcile(paymentId: number) {
  const p = await prisma.payment.findUnique({ where: { id: paymentId } });
  if (!p) throw notFound("Payment");
  if (env.PAYMENTS_MODE === "hubtel" && (Date.now() - p.createdAt.getTime()) / 60_000 < STATUS_CHECK_AFTER_MIN) {
    throw forbidden(`Hubtel asks for status checks only after ${STATUS_CHECK_AFTER_MIN} minutes. Wait for the callback first.`);
  }
  return reconcilePayment(paymentId);
}

// --- background safety net: callbacks can be lost, so pending payments and SMS are re-checked on a timer ---
export async function reconcileDuePayments() {
  const due = await prisma.payment.findMany({
    where: { status: "PENDING", method: { in: ["MOBILE_MONEY", "CARD"] }, createdAt: { lte: new Date(Date.now() - STATUS_CHECK_AFTER_MIN * 60_000) },
      OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lte: new Date(Date.now() - 2 * 60_000) } }] },
    take: 25, orderBy: { id: "asc" },
  });
  for (const p of due) await reconcilePayment(p.id).catch(e => console.error("reconcile failed", p.id, e));
}

export async function refreshDueSms() {
  const due = await prisma.smsLog.findMany({
    where: { status: "SUBMITTED", provider: "HUBTEL", createdAt: { gte: new Date(Date.now() - 24 * 3600_000) },
      OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lte: new Date(Date.now() - 2 * 60_000) } }] },
    take: 25, orderBy: { id: "asc" },
  });
  for (const s of due) await refreshSmsStatus(s.id).catch(() => {});
}

export function startBackgroundJobs() {
  const run = () => { void reconcileDuePayments(); void refreshDueSms(); };
  setInterval(run, 60_000).unref();
}

// Mock mode only: lets the sandbox-style test numbers resolve themselves a few seconds later.
setMockAutoResolver(async (reference, failed) => {
  const p = await prisma.payment.findUnique({ where: { reference } });
  if (p) await reconcilePayment(p.id, { callback: failed ? { ResponseCode: "2001", Data: { Description: "Mock: declined by customer" } } : { ResponseCode: "0000" } }).catch(() => {});
});
