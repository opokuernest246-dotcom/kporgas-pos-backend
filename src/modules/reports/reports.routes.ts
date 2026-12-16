import { Router } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../../config/db.js";
import { requireRole } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { audit } from "../../utils/audit.js";
import { badRequest, conflict, notFound } from "../../utils/errors.js";
import { exportFormat, sendExport, type Section } from "./export.js";
import { companyReport, dailyReport, dailySalesPeriod, dailySalesWeek, dayStart, todayStr, type Filters } from "./reports.service.js";
import { stockAudit, type StockAuditFilters } from "./stock-audit.service.js";

export const reportsRouter = Router();
reportsRouter.use(requireRole("MANAGER"));

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.");
const filterQuery = z.object({
  from: day.optional(), to: day.optional(), branchId: z.coerce.number().int().positive().optional(), sellerId: z.coerce.number().int().positive().optional(),
  productId: z.coerce.number().int().positive().optional(), categoryId: z.coerce.number().int().positive().optional(), paymentMethod: z.enum(["CASH", "MOBILE_MONEY", "CARD", "OTHER"]).optional(),
});
const monthStart = () => `${todayStr().slice(0, 8)}01`;
const toFilters = (q: z.infer<typeof filterQuery>): Filters => {
  const f = { ...q, from: q.from ?? monthStart(), to: q.to ?? todayStr() };
  if (f.from > f.to) throw badRequest("The start date must be on or before the end date.");
  return f;
};

reportsRouter.get("/company", asyncHandler(async (req, res) => { res.json(await companyReport(toFilters(filterQuery.parse(req.query)))); }));

const stockAuditDay = day.refine(value => {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}, "Enter a valid calendar date.");
const stockAuditQuery = z.object({
  from: stockAuditDay.optional(), to: stockAuditDay.optional(),
  branchId: z.coerce.number().int().positive().optional(), categoryId: z.coerce.number().int().positive().optional(),
  search: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
const toStockAuditFilters = (q: z.infer<typeof stockAuditQuery>): StockAuditFilters => {
  const f = { ...q, from: q.from ?? monthStart(), to: q.to ?? todayStr() };
  if (f.from > f.to) throw badRequest("The start date must be on or before the end date.");
  return f;
};

reportsRouter.get("/stock-audit", asyncHandler(async (req, res) => {
  res.json(await stockAudit(toStockAuditFilters(stockAuditQuery.parse(req.query))));
}));

reportsRouter.get("/stock-audit/export", asyncHandler(async (req, res) => {
  const filters = toStockAuditFilters(stockAuditQuery.parse(req.query));
  const format = exportFormat(req.query.format);
  const first = await stockAudit({ ...filters, page: 1, pageSize: 100 });
  const rows = [...first.rows];
  const productTotals = [...first.productTotals];
  for (let page = 2; page <= first.totalPages; page++) {
    const next = await stockAudit({ ...filters, page, pageSize: 100 });
    rows.push(...next.rows);
    productTotals.push(...next.productTotals);
  }
  const exportRows = rows.map(row => ({
    ...row,
    received: row.purchaseReceived + row.fromOtherBranches + row.sellableReturns,
    matchesLive: row.matchesLive === null ? "n/a" : row.matchesLive ? "Yes" : "No",
  }));
  const columns = [
    { header: "Branch", key: "branchName" }, { header: "Product", key: "productName", width: 28 },
    { header: "Category", key: "categoryName" }, { header: "Opening", key: "opening" },
    { header: "Purchase received", key: "purchaseReceived" }, { header: "From branches", key: "fromOtherBranches" },
    { header: "Returns", key: "sellableReturns" }, { header: "Other additions", key: "otherAdditions" },
    { header: "Received", key: "received" }, { header: "Sold", key: "sold" }, { header: "Sent out", key: "transferredOut" },
    { header: "Other deductions", key: "otherDeductions" }, { header: "Closing", key: "closing" },
    { header: "Left now", key: "leftNow" }, { header: "Reserved", key: "reservedQty" },
    { header: "Damaged", key: "damagedQty" }, { header: "In transit", key: "unitsInTransit" },
    { header: "Cost price", key: "costPrice" }, { header: "Value at cost", key: "valueAtCost" },
    { header: "Matches live", key: "matchesLive" },
  ];
  await sendExport(res, format, `stock-audit-${filters.from}-to-${filters.to}`,
    `Stock audit ${filters.from} to ${filters.to}`, [
      { title: "By branch and product", columns, rows: exportRows, pdfLayout: format === "pdf" ? "records" : undefined },
      { title: "Company by product", columns: [
        { header: "Product", key: "productName", width: 28 }, { header: "Category", key: "categoryName" },
        { header: "Received", key: "received" }, { header: "Sold", key: "sold" }, { header: "Sent out", key: "transferredOut" }, { header: "Left now", key: "leftNow" },
        { header: "In transit", key: "unitsInTransit" }, { header: "Value at cost", key: "valueAtCost" },
      ], rows: productTotals, pdfLayout: format === "pdf" ? "records" : undefined },
    ]);
}));

reportsRouter.get("/company/export", asyncHandler(async (req, res) => {
  const r = await companyReport(toFilters(filterQuery.parse(req.query)));
  const t = r.totals as Record<string, string | number | null>;
  const metrics = Object.entries(t).map(([metric, value]) => ({ metric, value: value ?? "n/a" }));
  const sections: Section[] = [
    { title: "Summary", columns: [{ header: "Metric", key: "metric", width: 26 }, { header: "Value", key: "value", width: 18 }], rows: [{ metric: "Period", value: `${r.filters.from} to ${r.filters.to}` }, ...metrics, ...r.notes.map(n => ({ metric: "Note", value: n }))] },
    { title: "By branch", columns: Object.keys(r.byBranch[0] ?? { branchName: "" }).map(k => ({ header: k, key: k })), rows: r.byBranch as Record<string, string | number | null>[] },
    { title: "Payment methods", columns: [{ header: "Method", key: "method" }, { header: "Transactions", key: "transactions" }, { header: "Amount (GHS)", key: "amount" }], rows: r.byPaymentMethod },
    { title: "Daily revenue", columns: [{ header: "Date", key: "date" }, { header: "Revenue (GHS)", key: "revenue" }, { header: "Transactions", key: "transactions" }], rows: r.byDay },
    { title: "Top products", columns: [{ header: "Product", key: "name", width: 30 }, { header: "Units", key: "units" }, { header: "Revenue (GHS)", key: "revenue" }], rows: r.topProducts },
    { title: "Sellers", columns: [{ header: "Seller", key: "name", width: 26 }, { header: "Transactions", key: "transactions" }, { header: "Revenue (GHS)", key: "revenue" }], rows: r.sellers },
    { title: "Inventory now", columns: [{ header: "Branch", key: "branchName" }, { header: "Units", key: "units" }, { header: "Damaged", key: "damaged" }, { header: "Value at cost", key: "value" }, { header: "Low", key: "lowStock" }, { header: "Out", key: "outOfStock" }], rows: r.inventory.branches },
    { title: "Transfers", columns: [{ header: "Reference", key: "reference" }, { header: "From", key: "from" }, { header: "To", key: "to" }, { header: "Status", key: "status" }, { header: "Units", key: "units" }], rows: r.transfers.recent.map(t => ({ reference: t.reference, from: t.from, to: t.to, status: t.status, units: t.units })) },
  ];
  await sendExport(res, exportFormat(req.query.format), `company-report-${r.filters.from}-to-${r.filters.to}`, `KPORGAS company report ${r.filters.from} to ${r.filters.to}`, sections);
}));

const dailyQuery = z.object({ branchId: z.coerce.number().int().positive(), date: day.optional() });
const validCalendarDay = day.refine(value => {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}, "Enter a valid calendar date.");

reportsRouter.get("/daily", asyncHandler(async (req, res) => {
  const q = dailyQuery.parse(req.query);
  if (!(await prisma.branch.findUnique({ where: { id: q.branchId } }))) throw notFound("Branch");
  res.json(await dailyReport(q.branchId, q.date ?? todayStr()));
}));

reportsRouter.post("/daily/sales", validateBody(z.object({
  branchId: z.number().int().positive(),
  date: validCalendarDay,
  amount: z.string().regex(/^\d{1,10}(?:\.\d{1,2})?$/, "Enter a non-negative amount with up to two decimal places."),
})), asyncHandler(async (req, res) => {
  const body = req.body as { branchId: number; date: string; amount: string };
  if (body.date > todayStr()) throw badRequest("Sales can only be recorded for today or an earlier date.");
  if (!(await prisma.branch.findUnique({ where: { id: body.branchId } }))) throw notFound("Branch");

  const where = { branchId_closingDate: { branchId: body.branchId, closingDate: dayStart(body.date) } };
  const previous = await prisma.branchDailyClosing.findUnique({ where });
  const amount = new Prisma.Decimal(body.amount);
  await prisma.branchDailyClosing.upsert({
    where,
    update: { salesAmount: amount },
    create: { branchId: body.branchId, closingDate: dayStart(body.date), salesAmount: amount },
  });
  await audit({
    userId: req.auth!.user.id,
    action: "DAILY_SALES_RECORDED",
    entity: "branch",
    entityId: body.branchId,
    metadata: { date: body.date, previousAmount: previous?.salesAmount?.toFixed(2) ?? null, salesAmount: amount.toFixed(2) },
    ip: req.ip,
  });
  res.json({ date: body.date, branchId: body.branchId, salesAmount: amount.toFixed(2) });
}));

reportsRouter.get("/daily-sales/weekly", asyncHandler(async (req, res) => {
  const { weekOf } = z.object({ weekOf: validCalendarDay.default(todayStr()) }).parse(req.query);
  if (weekOf > todayStr()) throw badRequest("Choose today or an earlier date for the weekly report.");
  res.json(await dailySalesWeek(weekOf));
}));

reportsRouter.get("/daily-sales/period", asyncHandler(async (req, res) => {
  const query = z.object({
    period: z.enum(["week", "month", "year"]),
    date: validCalendarDay.default(todayStr()),
  }).parse(req.query);
  res.json(await dailySalesPeriod(query.period, query.date));
}));

reportsRouter.get("/daily/export", asyncHandler(async (req, res) => {
  const q = dailyQuery.parse(req.query);
  const r = await dailyReport(q.branchId, q.date ?? todayStr());
  const rowsOf = (o: object) => Object.entries(o).map(([metric, value]) => ({ metric, value: value as string | number | null }));
  await sendExport(res, exportFormat(req.query.format), `daily-${r.branch.code}-${r.date}`, `${r.branch.name} daily closing report ${r.date}`, [
    { title: "Stock", columns: [
      { header: "Product", key: "name", width: 28 }, { header: "Opening", key: "opening" },
      { header: "Purchase received", key: "purchaseReceived" }, { header: "From branches", key: "fromOtherBranches" },
      { header: "Other +", key: "otherAdditions" }, { header: "Returns", key: "sellableReturns" },
      { header: "Sold", key: "sold" }, { header: "Transferred out", key: "transferredOut" },
      { header: "Other -", key: "otherDeductions" }, { header: "Closing", key: "closing" },
    ], rows: r.stock.rows },
    { title: "Sales", columns: [{ header: "Metric", key: "metric", width: 24 }, { header: "Value", key: "value" }], rows: rowsOf(r.sales) },
    { title: "Financial", columns: [{ header: "Metric", key: "metric", width: 24 }, { header: "Value", key: "value" }], rows: rowsOf(r.financial) },
    { title: "Transfers", columns: [{ header: "Reference", key: "reference" }, { header: "From", key: "from" }, { header: "To", key: "to" }, { header: "Status", key: "status" }], rows: r.transfers.rows.map(t => ({ reference: t.reference, from: t.from, to: t.to, status: t.status })) },
  ]);
}));

// Daily closing: the Manager reviews a branch's day and closes it, which stores a snapshot. A closed day can be reopened (audited).
const closeSchema = z.object({ branchId: z.number().int().positive(), date: day, notes: z.string().trim().max(500).optional() });
reportsRouter.post("/daily/close", validateBody(closeSchema), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof closeSchema>;
  if (b.date > todayStr()) throw badRequest("A future day cannot be closed.");
  const where = { branchId_closingDate: { branchId: b.branchId, closingDate: dayStart(b.date) } };
  if ((await prisma.branchDailyClosing.findUnique({ where }))?.status === "CLOSED") throw conflict("This day is already closed. Reopen it first.");
  const snapshot = JSON.parse(JSON.stringify(await dailyReport(b.branchId, b.date)));
  const data = { status: "CLOSED" as const, snapshot, notes: b.notes ?? null, closedById: req.auth!.user.id, closedAt: new Date() };
  const row = await prisma.branchDailyClosing.upsert({ where, update: data, create: { branchId: b.branchId, closingDate: dayStart(b.date), ...data } });
  await audit({ userId: req.auth!.user.id, action: "DAY_CLOSED", entity: "branch", entityId: b.branchId, metadata: { date: b.date }, ip: req.ip });
  res.json({ closing: { id: row.id, status: row.status, closedAt: row.closedAt } });
}));

reportsRouter.post("/daily/reopen", validateBody(z.object({ branchId: z.number().int().positive(), date: day })), asyncHandler(async (req, res) => {
  const where = { branchId_closingDate: { branchId: req.body.branchId, closingDate: dayStart(req.body.date) } };
  if (!(await prisma.branchDailyClosing.findUnique({ where }))) throw notFound("Closing");
  await prisma.branchDailyClosing.update({ where, data: { status: "OPEN" } });
  await audit({ userId: req.auth!.user.id, action: "DAY_REOPENED", entity: "branch", entityId: req.body.branchId, metadata: { date: req.body.date }, ip: req.ip });
  res.json({ status: "OPEN" });
}));

reportsRouter.get("/daily/closings", asyncHandler(async (req, res) => {
  const q = z.object({ branchId: z.coerce.number().int().positive().optional(), from: day.optional(), to: day.optional() }).parse(req.query);
  const rows = await prisma.branchDailyClosing.findMany({
    where: { ...(q.branchId && { branchId: q.branchId }), ...((q.from || q.to) && { closingDate: { ...(q.from && { gte: dayStart(q.from) }), ...(q.to && { lte: dayStart(q.to) }) } }) },
    include: { branch: { select: { name: true } } }, orderBy: [{ closingDate: "desc" }, { branchId: "asc" }], take: 200 });
  res.json({ closings: rows.map(r => ({ id: r.id, branchId: r.branchId, branchName: r.branch.name, date: r.closingDate.toISOString().slice(0, 10), status: r.status, closedAt: r.closedAt, notes: r.notes })) });
}));

// Manager dashboard: everything is calculated from stored records.
reportsRouter.get("/dashboard", asyncHandler(async (_req, res) => {
  const today = todayStr();
  const weekAgo = new Date(Date.now() - 6 * 86_400_000).toISOString().slice(0, 10);
  const [t, m, w, counts, pending, recentSales, recentMoves, recentTransfers] = await Promise.all([
    companyReport({ from: today, to: today }), companyReport({ from: monthStart(), to: today }), companyReport({ from: weekAgo, to: today }),
    Promise.all([prisma.branch.count({ where: { isActive: true } }), prisma.user.count({ where: { role: "SELLER", isActive: true } }), prisma.product.count({ where: { isActive: true } })]),
    prisma.stockTransfer.groupBy({ by: ["status"], _count: true, where: { status: { in: ["PENDING_APPROVAL", "APPROVED", "IN_TRANSIT", "PARTIALLY_RECEIVED"] } } }),
    prisma.sale.findMany({ where: { status: "COMPLETED" }, orderBy: { id: "desc" }, take: 6, select: { id: true, saleNumber: true, total: true, completedAt: true, branch: { select: { name: true } }, seller: { select: { name: true } } } }),
    prisma.stockMovement.findMany({ orderBy: { id: "desc" }, take: 6, select: { id: true, type: true, quantityChange: true, createdAt: true, branch: { select: { name: true } }, product: { select: { name: true } } } }),
    prisma.stockTransfer.findMany({ orderBy: { id: "desc" }, take: 5, include: { fromBranch: { select: { name: true } }, toBranch: { select: { name: true } } } }),
  ]);
  const c = (s: string) => pending.find(p => p.status === s)?._count ?? 0;
  res.json({
    today: t.totals, month: m.totals, last7Days: w.byDay, branchesMonth: m.byBranch, paymentMethodsMonth: m.byPaymentMethod, topProductsMonth: m.topProducts, sellersMonth: m.sellers, bestBranch: m.bestBranch,
    totals: { branches: counts[0], sellers: counts[1], products: counts[2] }, inventory: m.inventory,
    transfers: { pendingApproval: c("PENDING_APPROVAL"), approved: c("APPROVED"), inTransit: c("IN_TRANSIT") + c("PARTIALLY_RECEIVED"), stockInTransitUnits: m.inventory.inTransitUnits },
    alerts: { lowStock: m.inventory.lowStock, outOfStock: m.inventory.outOfStock, pendingTransfers: c("PENDING_APPROVAL"), discrepancies: m.transfers.discrepancies },
    recent: { sales: recentSales.map(s => ({ id: s.id, saleNumber: s.saleNumber, total: s.total.toFixed(2), at: s.completedAt, branch: s.branch.name, seller: s.seller.name })),
      movements: recentMoves.map(x => ({ id: x.id.toString(), type: x.type, change: x.quantityChange, at: x.createdAt, branch: x.branch.name, product: x.product.name })),
      transfers: recentTransfers.map(x => ({ id: x.id, reference: x.reference, status: x.status, from: x.fromBranch.name, to: x.toBranch.name })) },
  });
}));
