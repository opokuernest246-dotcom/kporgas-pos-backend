import { prisma } from "../../config/db.js";
import { env } from "../../config/env.js";
import { conflict, notFound } from "../../utils/errors.js";

const METHOD_LABEL = { CASH: "Cash", MOBILE_MONEY: "Mobile Money", CARD: "Card", OTHER: "Other" } as const;

export interface ReceiptData {
  saleId: number; companyName: string; branchName: string; receiptNumber: string; saleNumber: string; issuedAt: Date; sellerName: string;
  customerPhone: string | null;
  items: { name: string; quantity: number; unitPrice: string; lineTotal: string }[];
  subtotal: string; discountName: string | null; discountAmount: string; taxName: string | null; taxRatePercent: string | null; taxMode: string | null; taxAmount: string; total: string;
  payments: { method: string; label: string; amount: string; tendered: string | null; change: string | null; reference: string | null }[];
}

/** Receipts exist only for completed (paid) sales. */
export async function loadReceipt(saleId: number): Promise<ReceiptData> {
  const sale = await prisma.sale.findUnique({
    where: { id: saleId },
    include: { branch: true, seller: { select: { name: true } }, items: { orderBy: { id: "asc" } }, payments: { where: { status: "SUCCESSFUL" } }, receipt: true },
  });
  if (!sale) throw notFound("Sale");
  if (sale.status !== "COMPLETED" || !sale.receipt) throw conflict("A receipt is only available once the sale is paid.");
  return {
    saleId, companyName: env.COMPANY_NAME, branchName: sale.branch.name, receiptNumber: sale.receipt.receiptNumber, saleNumber: sale.saleNumber ?? "",
    issuedAt: sale.completedAt ?? sale.receipt.issuedAt, sellerName: sale.seller.name, customerPhone: sale.customerPhone,
    items: sale.items.map(i => ({ name: i.productName, quantity: i.quantity, unitPrice: i.unitPrice.toFixed(2), lineTotal: i.lineTotal.toFixed(2) })),
    subtotal: sale.subtotal.toFixed(2), discountName: sale.discountName, discountAmount: sale.discountAmount.toFixed(2),
    taxName: sale.taxName, taxRatePercent: sale.taxRatePercent?.toString() ?? null, taxMode: sale.taxMode, taxAmount: sale.taxAmount.toFixed(2), total: sale.total.toFixed(2),
    payments: sale.payments.map(p => ({ method: p.method, label: p.methodLabel ?? METHOD_LABEL[p.method], amount: p.amount.toFixed(2),
      tendered: p.amountTendered?.toFixed(2) ?? null, change: p.changeGiven?.toFixed(2) ?? null, reference: p.reference })),
  };
}
