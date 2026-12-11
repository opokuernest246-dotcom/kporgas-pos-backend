import type { Response } from "express";
import PDFDocument from "pdfkit";
import type { ReceiptData } from "./receipts.service.js";

/** 80mm-wide receipt. Helvetica has no cedi sign, so amounts are written as GHS. */
export function streamReceiptPdf(r: ReceiptData, res: Response) {
  const height = 252 + r.items.length * 28 + r.payments.length * 26 + (Number(r.discountAmount) > 0 ? 14 : 0) + (r.taxName ? 14 : 0);
  const doc = new PDFDocument({ size: [226, height], margin: 14 });
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="${r.receiptNumber}.pdf"`);
  doc.pipe(res);

  const row = (l: string, v: string, bold = false) => {
    doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(bold ? 10 : 8.5);
    const y = doc.y;
    doc.text(l, 14, y, { width: 120 });
    doc.text(v, 100, y, { width: 98, align: "right" });
    doc.moveDown(0.2);
  };

  doc.font("Helvetica-Bold").fontSize(12).text(r.companyName, { align: "center" });
  doc.font("Helvetica").fontSize(9).text(r.branchName, { align: "center" });
  doc.moveDown(0.5).fontSize(8.5);
  doc.text(`Receipt: ${r.receiptNumber}`).text(`Date: ${r.issuedAt.toISOString().slice(0, 16).replace("T", " ")} UTC`).text(`Served by: ${r.sellerName}`);
  doc.moveDown(0.4).text("-".repeat(46));

  for (const i of r.items) {
    doc.font("Helvetica").fontSize(8.5).text(i.name, { width: 198 });
    row(`${i.quantity} x ${i.unitPrice}`, i.lineTotal);
  }
  doc.text("-".repeat(46));
  row("Subtotal", r.subtotal);
  if (Number(r.discountAmount) > 0) row(`Discount${r.discountName ? ` (${r.discountName})` : ""}`, `-${r.discountAmount}`);
  if (r.taxName) row(`${r.taxName} ${r.taxRatePercent}%${r.taxMode === "INCLUSIVE" ? " (incl)" : ""}`, r.taxAmount);
  row("TOTAL (GHS)", r.total, true);
  doc.moveDown(0.3);
  for (const p of r.payments) {
    row(`Paid: ${p.label}`, p.tendered ?? p.amount);
    if (p.change && Number(p.change) > 0) row("Change", p.change);
  }
  doc.moveDown(0.8).font("Helvetica").fontSize(9).text("Thank you for shopping with us!", 14, doc.y, { align: "center", width: 198 });
  doc.moveDown(0.4).fontSize(8).text("Made by Ernest Devs", 14, doc.y, { align: "center", width: 198 });
  doc.text("+233595916015", 14, doc.y, { align: "center", width: 198 });
  doc.end();
}
