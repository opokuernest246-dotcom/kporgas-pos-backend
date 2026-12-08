import { Prisma } from "@prisma/client";
import { prisma } from "../../config/db.js";
import type { AuthUser } from "../../types/express.js";
import { AppError, badRequest, conflict, forbidden, notFound } from "../../utils/errors.js";
import { alertManagersForLowStock } from "../inventory/low-stock-alerts.js";
import { applyStockChange, type LowStockEvent } from "../inventory/stock.service.js";
import { afterSaleCompleted } from "../receipts/receipts.service.js";
import { maskPhone } from "../sms/sms.service.js";
import { calculateTotals, type TaxConfig } from "./pricing.js";
import type { CreateSaleInput } from "./sales.schemas.js";

export type Db = Prisma.TransactionClient;
const D = Prisma.Decimal;

export const saleInclude = {
  seller: { select: { id: true, name: true } },
  branch: { select: { id: true, name: true, code: true } },
  items: { orderBy: { id: "asc" as const } },
  payments: { orderBy: { id: "asc" as const } },
  receipt: true,
} satisfies Prisma.SaleInclude;
export type FullSale = Prisma.SaleGetPayload<{ include: typeof saleInclude }>;

export const presentSale = (s: FullSale) => ({
  id: s.id, saleNumber: s.saleNumber, status: s.status, createdAt: s.createdAt, completedAt: s.completedAt, receiptNumber: s.receipt?.receiptNumber ?? null,
  customerPhone: s.customerPhone, subtotal: s.subtotal.toFixed(2), discountName: s.discountName, discountAmount: s.discountAmount.toFixed(2),
  taxName: s.taxName, taxRatePercent: s.taxRatePercent?.toString() ?? null, taxMode: s.taxMode, taxAmount: s.taxAmount.toFixed(2),
  total: s.total.toFixed(2), seller: s.seller, branch: s.branch,
  items: s.items.map(i => ({ id: i.id, productId: i.productId, productName: i.productName, quantity: i.quantity,
    unitPrice: i.unitPrice.toFixed(2), lineTotal: i.lineTotal.toFixed(2) })),
  payments: s.payments.map(p => ({ id: p.id, method: p.method, methodLabel: p.methodLabel, status: p.status, amount: p.amount.toFixed(2),
    amountTendered: p.amountTendered?.toFixed(2) ?? null, changeGiven: p.changeGiven?.toFixed(2) ?? null, paidAt: p.paidAt,
    checkoutUrl: p.checkoutUrl, failureReason: p.failureReason, payerPhone: p.payerPhone ? maskPhone(p.payerPhone) : null })),
});

export async function getTaxConfig(db: Db): Promise<TaxConfig> {
  const row = await db.systemSetting.findUnique({ where: { key: "tax" } });
  const v = (row?.value ?? {}) as Partial<TaxConfig>;
  return { enabled: !!v.enabled, name: v.name ?? "Tax", ratePercent: v.ratePercent ?? "0", mode: v.mode === "INCLUSIVE" ? "INCLUSIVE" : "EXCLUSIVE" };
}

export async function getOtherPaymentMethods(db: Db): Promise<string[]> {
  const row = await db.systemSetting.findUnique({ where: { key: "payment_methods" } });
  const v = (row?.value ?? {}) as { other?: string[] };
  return Array.isArray(v.other) ? v.other : [];
}

export const usableDiscountWhere = (now = new Date()): Prisma.DiscountRuleWhereInput => ({
  isActive: true,
  AND: [{ OR: [{ startsAt: null }, { startsAt: { lte: now } }] }, { OR: [{ endsAt: null }, { endsAt: { gte: now } }] }],
});

export async function assertSellerBranch(db: Db, seller: AuthUser) {
  if (!seller.branchId) throw forbidden("You are not assigned to a branch.");
  const branch = await db.branch.findUnique({ where: { id: seller.branchId } });
  if (!branch || !branch.isActive) throw forbidden("Your branch is not active.");
  return branch;
}

/** Prices, costs, discount and tax all come from the database. Nothing numeric is taken from the client. */
export async function buildQuote(db: Db, items: { productId: number; quantity: number }[], discountRuleId?: number | null) {
  const ids = items.map(i => i.productId);
  const products = await db.product.findMany({
    where: { id: { in: ids }, isActive: true, category: { isActive: true } },
    select: { id: true, name: true, sellingPrice: true, costPrice: true },
  });
  if (products.length !== ids.length) throw badRequest("A product in the cart is no longer available.");
  const byId = new Map(products.map(p => [p.id, p]));

  const rule = discountRuleId ? await db.discountRule.findFirst({ where: { id: discountRuleId, ...usableDiscountWhere() } }) : null;
  if (discountRuleId && !rule) throw badRequest("That discount is not available.");
  const tax = await getTaxConfig(db);

  const lines = items.map(i => {
    const p = byId.get(i.productId)!;
    return { productId: p.id, name: p.name, unitPrice: p.sellingPrice.toFixed(2), unitCost: p.costPrice.toFixed(2), quantity: i.quantity };
  });
  const totals = calculateTotals(lines, rule ? { type: rule.type, value: rule.value.toFixed(2) } : null, tax);
  return { lines: lines.map((l, i) => ({ ...l, lineTotal: totals.lineTotals[i]!.toFixed(2) })), totals, rule, tax };
}
export type Quote = Awaited<ReturnType<typeof buildQuote>>;

/** Columns shared by completed and pending sales. */
export const saleData = (q: Quote) => ({
  subtotal: q.totals.subtotal, discountRuleId: q.rule?.id ?? null, discountName: q.rule?.name ?? null, discountAmount: q.totals.discountAmount,
  taxName: q.tax.enabled ? q.tax.name : null, taxRatePercent: q.tax.enabled ? q.tax.ratePercent : null,
  taxMode: q.tax.enabled ? q.tax.mode : null, taxAmount: q.totals.taxAmount, total: q.totals.total,
  items: { create: q.lines.map(l => ({ productId: l.productId, productName: l.name, quantity: l.quantity, unitPrice: l.unitPrice, unitCost: l.unitCost, lineTotal: l.lineTotal })) },
});

export const saleNumberFor = (code: string, id: number) => `${code}-${String(id).padStart(6, "0")}`;

export async function upsertCustomer(db: Db, phone: string | null) {
  if (!phone) return null;
  await db.customer.createMany({ data: [{ phone }], skipDuplicates: true });
  return (await db.customer.findUniqueOrThrow({ where: { phone } })).id;
}

const quoteView = (q: Quote) => ({
  subtotal: q.totals.subtotal.toFixed(2),
  discountName: q.rule?.name ?? null, discountAmount: q.totals.discountAmount.toFixed(2),
  taxName: q.tax.enabled ? q.tax.name : null, taxMode: q.tax.mode, taxRatePercent: q.tax.enabled ? q.tax.ratePercent : null,
  taxAmount: q.totals.taxAmount.toFixed(2), total: q.totals.total.toFixed(2),
});

/** Cart preview: same pricing code as checkout, plus current availability so the POS can warn early. */
export async function preview(seller: AuthUser, input: { items: { productId: number; quantity: number }[]; discountRuleId?: number | null }) {
  await assertSellerBranch(prisma, seller);
  const q = await buildQuote(prisma, input.items, input.discountRuleId);
  const stock = await prisma.branchInventory.findMany({
    where: { branchId: seller.branchId!, productId: { in: input.items.map(i => i.productId) } },
    select: { productId: true, quantity: true, reservedQty: true },
  });
  const avail = new Map(stock.map(s => [s.productId, s.quantity - s.reservedQty]));
  return {
    lines: q.lines.map(l => {
      const available = avail.get(l.productId) ?? 0;
      return { productId: l.productId, name: l.name, unitPrice: l.unitPrice, quantity: l.quantity, lineTotal: l.lineTotal, available, insufficient: l.quantity > available };
    }),
    ...quoteView(q),
  };
}

export async function findExistingByRequest(seller: AuthUser, clientRequestId: string) {
  const s = await prisma.sale.findUnique({ where: { clientRequestId }, include: saleInclude });
  if (!s) return null;
  if (s.sellerId !== seller.id) throw conflict("This request id was already used.");
  return s;
}

export const isRequestIdClash = (e: unknown) =>
  (e as { code?: string }).code === "P2002" && JSON.stringify((e as { meta?: unknown }).meta ?? "").includes("clientRequestId");

export async function getSaleForUser(user: AuthUser, id: number) {
  const sale = await prisma.sale.findFirst({ where: { id, ...(user.role === "MANAGER" ? {} : { sellerId: user.id }) }, include: saleInclude });
  if (!sale) throw notFound("Sale");
  return sale;
}

/** Cash and manually-confirmed "other" payments: the sale completes immediately, in one transaction with the stock deduction. */
export async function createCompletedSale(seller: AuthUser, input: CreateSaleInput & { payment: { method: "CASH" | "OTHER" } }) {
  const prior = await findExistingByRequest(seller, input.clientRequestId);
  if (prior) return { sale: prior, duplicate: true };

  const lowStockEvents: LowStockEvent[] = [];
  try {
    const sale = await prisma.$transaction(async tx => {
      const branch = await assertSellerBranch(tx, seller);
      const q = await buildQuote(tx, input.items, input.discountRuleId);
      const pay = input.payment;
      const now = new Date();

      let payment: Prisma.PaymentCreateWithoutSaleInput;
      if (pay.method === "CASH") {
        const tendered = new D(pay.amountTendered);
        if (tendered.lt(q.totals.total)) throw badRequest("The amount received is less than the total.");
        payment = { method: "CASH", status: "SUCCESSFUL", amount: q.totals.total, amountTendered: tendered, changeGiven: tendered.sub(q.totals.total), paidAt: now };
      } else {
        const allowed = await getOtherPaymentMethods(tx);
        const label = allowed.find(m => m.toLowerCase() === pay.methodLabel.toLowerCase());
        if (!label) throw badRequest("That payment method is not available.");
        payment = { method: "OTHER", status: "SUCCESSFUL", amount: q.totals.total, methodLabel: label, externalTransactionId: pay.reference ?? null, paidAt: now };
      }

      const customerId = await upsertCustomer(tx, input.customerPhone);
      const created = await tx.sale.create({ data: {
        clientRequestId: input.clientRequestId, branchId: branch.id, sellerId: seller.id, customerId, customerPhone: input.customerPhone,
        ...saleData(q), status: "COMPLETED", completedAt: now, payments: { create: payment },
      }});
      const saleNumber = saleNumberFor(branch.code, created.id);
      await tx.sale.update({ where: { id: created.id }, data: { saleNumber } });
      await tx.receipt.create({ data: { saleId: created.id, receiptNumber: `RC-${saleNumber}` } });

      // Fixed product order so concurrent checkouts cannot deadlock each other.
      for (const line of [...q.lines].sort((a, b) => a.productId - b.productId)) {
        try {
          const change = await applyStockChange(tx, { branchId: branch.id, productId: line.productId, delta: -line.quantity, type: "SALE",
            referenceType: "sale", referenceId: created.id, userId: seller.id, reason: `Sale ${saleNumber}` });
          if (change.lowStockEvent) lowStockEvents.push(change.lowStockEvent);
        } catch (e) {
          if (e instanceof AppError && e.status === 409) throw conflict(`${line.name}: ${e.message}`);
          throw e;
        }
      }
      return tx.sale.findUniqueOrThrow({ where: { id: created.id }, include: saleInclude });
    }, { timeout: 20_000 });
    void alertManagersForLowStock(lowStockEvents, seller.id);
    void afterSaleCompleted(sale.id); // receipt SMS; failure never affects the sale
    return { sale, duplicate: false };
  } catch (e) {
    if (isRequestIdClash(e)) {
      const again = await findExistingByRequest(seller, input.clientRequestId);
      if (again) return { sale: again, duplicate: true };
    }
    throw e;
  }
}
