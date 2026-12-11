import { prisma } from "../../config/db.js";
import { env } from "../../config/env.js";
import { AppError, conflict, notFound } from "../../utils/errors.js";
import { sendSms } from "../sms/sms.service.js";

const METHOD_LABEL = { CASH: "Cash", MOBILE_MONEY: "Mobile Money", CARD: "Card", OTHER: "Other" } as const;

export interface ReceiptData {
  saleId: number; companyName: string; branchName: string; receiptNumber: string; saleNumber: string; issuedAt: Date; sellerName: string;
  customerPhone: string | null;
  items: { name: string; quantity: number; unitPrice: string; lineTotal: string }[];
  subtotal: string; discountName: string | null; discountAmount: string; taxName: string | null; taxRatePercent: string | null; taxMode: string | null; taxAmount: string; total: string;
  payments: { method: string; label: string; amount: string; tendered: string | null; change: string | null; reference: string | null }[];
  sms: { status: string; providerStatus: string | null; recipient: string; at: Date } | null;
}

/** Receipts exist only for completed (paid) sales. */
export async function loadReceipt(saleId: number): Promise<ReceiptData> {
  const sale = await prisma.sale.findUnique({
    where: { id: saleId },
    include: { branch: true, seller: { select: { name: true } }, items: { orderBy: { id: "asc" } }, payments: { where: { status: "SUCCESSFUL" } }, receipt: true },
  });
  if (!sale) throw notFound("Sale");
  if (sale.status !== "COMPLETED" || !sale.receipt) throw conflict("A receipt is only available once the sale is paid.");
  const sms = await prisma.smsLog.findFirst({ where: { saleId, purpose: "RECEIPT" }, orderBy: { id: "desc" } });
  return {
    saleId, companyName: env.COMPANY_NAME, branchName: sale.branch.name, receiptNumber: sale.receipt.receiptNumber, saleNumber: sale.saleNumber ?? "",
    issuedAt: sale.completedAt ?? sale.receipt.issuedAt, sellerName: sale.seller.name, customerPhone: sale.customerPhone,
    items: sale.items.map(i => ({ name: i.productName, quantity: i.quantity, unitPrice: i.unitPrice.toFixed(2), lineTotal: i.lineTotal.toFixed(2) })),
    subtotal: sale.subtotal.toFixed(2), discountName: sale.discountName, discountAmount: sale.discountAmount.toFixed(2),
    taxName: sale.taxName, taxRatePercent: sale.taxRatePercent?.toString() ?? null, taxMode: sale.taxMode, taxAmount: sale.taxAmount.toFixed(2), total: sale.total.toFixed(2),
    payments: sale.payments.map(p => ({ method: p.method, label: p.methodLabel ?? METHOD_LABEL[p.method], amount: p.amount.toFixed(2),
      tendered: p.amountTendered?.toFixed(2) ?? null, change: p.changeGiven?.toFixed(2) ?? null, reference: p.externalTransactionId })),
    sms: sms ? { status: sms.status, providerStatus: sms.providerStatus, recipient: sms.recipient, at: sms.createdAt } : null,
  };
}

const ascii = (s: string) => s.normalize("NFKD").replace(/[^\x20-\x7E]/g, "").trim(); // keeps the SMS in single-byte GSM encoding

/** Compact text receipt (GHS, plain ASCII). Long baskets are summarised so the SMS stays short. */
export function buildReceiptSms(r: ReceiptData): string {
  const d = r.issuedAt.toISOString().slice(0, 16).replace("T", " ");
  const lines = r.items.slice(0, 4).map(i => `${ascii(i.name).slice(0, 22)} x${i.quantity} ${i.lineTotal}`);
  if (r.items.length > 4) lines.push(`+${r.items.length - 4} more item(s)`);
  const pay = r.payments[0];
  const out = [ascii(r.companyName), ascii(r.branchName), `Receipt ${r.receiptNumber}`, `${d} UTC`, ...lines];
  if (Number(r.discountAmount) > 0) out.push(`Discount -${r.discountAmount}`);
  if (r.taxName) out.push(`${ascii(r.taxName)} ${r.taxAmount}${r.taxMode === "INCLUSIVE" ? " (incl)" : ""}`);
  out.push(`TOTAL GHS ${r.total}`);
  if (pay) out.push(`Paid: ${ascii(pay.label)}${pay.change && Number(pay.change) > 0 ? ` Change ${pay.change}` : ""}`);
  out.push(`Served by ${ascii(r.sellerName)}`, "Thank you!", "Made by Ernest Devs", "+233595916015");
  return out.join("\n");
}

export const MAX_SELLER_RESENDS = 3;

/** Sends (or resends) the receipt SMS. Returns the log row; never throws for gateway problems. */
export async function sendReceiptSms(saleId: number, opts: { to: string; sentById: number | null; isManager: boolean }) {
  if (!opts.isManager) {
    const n = await prisma.smsLog.count({ where: { saleId, purpose: "RECEIPT" } });
    if (n >= MAX_SELLER_RESENDS) throw new AppError(429, "RESEND_LIMIT", "This receipt has been sent the maximum number of times. Ask the Manager to send it again.");
  }
  const r = await loadReceipt(saleId);
  return sendSms({ to: opts.to, content: buildReceiptSms(r), purpose: "RECEIPT", saleId, sentById: opts.sentById });
}

/** Automatic SMS after a sale is paid. Fire-and-forget: a failure here must never reverse the sale. */
export async function afterSaleCompleted(saleId: number) {
  try {
    const sale = await prisma.sale.findUnique({ where: { id: saleId }, select: { customerPhone: true, sellerId: true } });
    if (!sale?.customerPhone) return;
    await sendReceiptSms(saleId, { to: sale.customerPhone, sentById: sale.sellerId, isManager: true });
  } catch (e) {
    if (env.NODE_ENV !== "test") console.error("Receipt SMS failed", e);
  }
}
