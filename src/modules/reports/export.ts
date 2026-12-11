import ExcelJS from "exceljs";
import type { Response } from "express";
import PDFDocument from "pdfkit";

export interface Section {
  title: string;
  columns: { header: string; key: string; width?: number }[];
  rows: Record<string, string | number | null>[];
  pdfLayout?: "records";
}

/** One export path for every report, so Excel and PDF always show the same numbers. */
export async function sendExport(res: Response, format: "xlsx" | "pdf", filename: string, title: string, sections: Section[]) {
  if (format === "xlsx") {
    const wb = new ExcelJS.Workbook();
    for (const s of sections) {
      const ws = wb.addWorksheet(s.title.slice(0, 31));
      ws.columns = s.columns.map(c => ({ header: c.header, key: c.key, width: c.width ?? 18 }));
      ws.getRow(1).font = { bold: true };
      ws.addRows(s.rows.map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v === null ? "" : v]))));
    }
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}.xlsx"`);
    await wb.xlsx.write(res);
    res.end();
    return;
  }
  const doc = new PDFDocument({ size: "A4", layout: "landscape", margin: 30 });
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}.pdf"`);
  doc.pipe(res);
  doc.font("Helvetica-Bold").fontSize(15).text(title);
  doc.font("Helvetica").fontSize(8).fillColor("#555").text(`Generated ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC`).fillColor("#000");
  const width = doc.page.width - 60;
  for (const s of sections) {
    doc.moveDown(0.8).font("Helvetica-Bold").fontSize(11).text(s.title);
    if (s.pdfLayout === "records") {
      if (s.rows.length === 0) {
        doc.font("Helvetica").fontSize(8).text("No data");
        continue;
      }
      for (const row of s.rows) {
        const text = s.columns.map(c => `${c.header}: ${String(row[c.key] ?? "")}`).join("\n");
        doc.font("Helvetica").fontSize(8);
        const rowHeight = doc.heightOfString(text, { width, lineGap: 2 });
        if (doc.y + rowHeight > doc.page.height - 50) doc.addPage();
        doc.text(text, 30, doc.y, { width, lineGap: 2 });
        doc.moveDown(0.6);
      }
      continue;
    }
    const cw = width / s.columns.length;
    const line = (cells: string[], bold: boolean) => {
      if (doc.y > doc.page.height - 50) doc.addPage();
      const y = doc.y;
      doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(8);
      cells.forEach((c, i) => doc.text(c, 30 + i * cw, y, { width: cw - 4, ellipsis: true, lineBreak: false }));
      doc.y = y + 13;
    };
    line(s.columns.map(c => c.header), true);
    if (s.rows.length === 0) line(["No data"], false);
    for (const r of s.rows) line(s.columns.map(c => String(r[c.key] ?? "")), false);
  }
  doc.end();
}

export const exportFormat = (v: unknown): "xlsx" | "pdf" => (v === "pdf" ? "pdf" : "xlsx");
