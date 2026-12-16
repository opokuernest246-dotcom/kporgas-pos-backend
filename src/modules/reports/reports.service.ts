import { Prisma } from "@prisma/client";
import { prisma } from "../../config/db.js";
import { inTransitTotals } from "../transfers/transit.js";

const D = Prisma.Decimal;
type Dec = Prisma.Decimal;
const d = (v: unknown) => new D(String(v ?? 0));
const f2 = (x: Dec) => x.toFixed(2);
export const dayStart = (s: string) => new Date(`${s}T00:00:00.000Z`);
export const dayAfter = (s: string) => new Date(dayStart(s).getTime() + 86_400_000);
export const todayStr = () => new Date().toISOString().slice(0, 10);
const OPEN_STATUSES = ["PENDING_APPROVAL", "APPROVED", "IN_TRANSIT", "PARTIALLY_RECEIVED"] as const;

/**
 * Every profit figure in the system comes from here, so every screen and export agrees.
 *   Revenue      = sales excluding tax - refunds excluding tax   (tax collected is a liability, not revenue)
 *   COGS         = cost of items sold - cost of items returned in sellable condition (damaged returns stay a cost)
 *   Gross profit = Revenue - COGS
 *   Net profit   = Gross profit - Expenses  (labelled "estimated": no tax, salaries beyond recorded expenses, etc.)
 * Transfers are internal stock movements and never appear here as sales, revenue or expenses.
 */
export function financials(p: { gross: Dec; discounts: Dec; total: Dec; tax: Dec; refundTotal: Dec; refundTax: Dec; soldCost: Dec; returnedCost: Dec; expenses: Dec | null }) {
  const revenue = p.total.sub(p.tax).sub(p.refundTotal.sub(p.refundTax));
  const cogs = p.soldCost.sub(p.returnedCost);
  const grossProfit = revenue.sub(cogs);
  return {
    grossSales: f2(p.gross), discounts: f2(p.discounts), totalSalesInclTax: f2(p.total), taxesCollected: f2(p.tax.sub(p.refundTax)), refunds: f2(p.refundTotal),
    revenue: f2(revenue), cogs: f2(cogs), grossProfit: f2(grossProfit),
    expenses: p.expenses ? f2(p.expenses) : null, estimatedNetProfit: p.expenses ? f2(grossProfit.sub(p.expenses)) : null,
  };
}

// ------------------------------------------------------------------ daily branch report
export async function dailyReport(branchId: number, date: string) {
  const start = dayStart(date), end = dayAfter(date);
  const branch = await prisma.branch.findUniqueOrThrow({ where: { id: branchId }, select: { id: true, name: true, code: true } });

  const [moves, opening, current] = await Promise.all([
    prisma.$queryRaw<{ productId: number; type: string; sgn: unknown; qty: unknown }[]>(Prisma.sql`
      SELECT "productId", "type", SIGN("quantityChange") AS sgn, SUM("quantityChange") AS qty FROM stock_movements
      WHERE "branchId" = ${branchId} AND "createdAt" >= ${start} AND "createdAt" < ${end}
      GROUP BY "productId", "type", SIGN("quantityChange")`),
    prisma.$queryRaw<{ productId: number; qty: unknown }[]>(Prisma.sql`
      SELECT "productId", SUM("quantityChange") AS qty FROM stock_movements
      WHERE "branchId" = ${branchId} AND "createdAt" < ${start} GROUP BY "productId"`),
    prisma.branchInventory.findMany({ where: { branchId }, select: { productId: true, quantity: true } }),
  ]);

  type Row = { productId: number; opening: number; purchaseReceived: number; fromOtherBranches: number; otherAdditions: number; sellableReturns: number; sold: number; transferredOut: number; otherDeductions: number };
  const rows = new Map<number, Row>();
  const get = (id: number): Row => { let r = rows.get(id); if (!r) { r = { productId: id, opening: 0, purchaseReceived: 0, fromOtherBranches: 0, otherAdditions: 0, sellableReturns: 0, sold: 0, transferredOut: 0, otherDeductions: 0 }; rows.set(id, r); } return r; };
  for (const o of opening) get(o.productId).opening = Number(o.qty);
  for (const m of moves) {
    const r = get(m.productId), q = Number(m.qty);
    if (m.type === "PURCHASE_RECEIVED") r.purchaseReceived += q;
    else if (m.type === "TRANSFER_RECEIVED") r.fromOtherBranches += q;
    else if (m.type === "RETURN") r.sellableReturns += q;
    else if (m.type === "SALE") r.sold += -q;
    else if (m.type === "TRANSFER_DISPATCHED") r.transferredOut += -q;
    else if (q > 0) r.otherAdditions += q; // initial stock, positive adjustments, other additions
    else r.otherDeductions += -q;          // negative adjustments and other deductions
  }
  const names = new Map((await prisma.product.findMany({ where: { id: { in: [...rows.keys()] } }, select: { id: true, name: true } })).map(p => [p.id, p.name]));
  // Closing Stock = Opening + Received + Other Additions + Sellable Returns - Units Sold - Transferred Out - Other Deductions
  const stockRows = [...rows.values()].map(r => ({ ...r, name: names.get(r.productId) ?? `#${r.productId}`,
    closing: r.opening + r.purchaseReceived + r.fromOtherBranches + r.otherAdditions + r.sellableReturns - r.sold - r.transferredOut - r.otherDeductions }))
    .filter(r => r.opening !== 0 || r.closing !== 0 || r.purchaseReceived || r.fromOtherBranches || r.otherAdditions || r.sellableReturns || r.sold || r.transferredOut || r.otherDeductions)
    .sort((a, b) => a.name.localeCompare(b.name));
  const sum = (k: keyof Row | "closing") => stockRows.reduce((n, r) => n + (k === "closing" ? r.closing : r[k] as number), 0);
  const isTodayOrLater = date >= todayStr();
  const matchesCurrent = isTodayOrLater ? stockRows.every(r => (current.find(c => c.productId === r.productId)?.quantity ?? 0) === r.closing) : null;

  const saleWhere = { branchId, status: "COMPLETED" as const, completedAt: { gte: start, lt: end } };
  const [agg, byMethod, [cogsRow], [refRow], [retRow], exp, transfers, closing] = await Promise.all([
    prisma.sale.aggregate({ where: saleWhere, _sum: { subtotal: true, discountAmount: true, taxAmount: true, total: true }, _count: true }),
    prisma.payment.groupBy({ by: ["method"], where: { status: "SUCCESSFUL", sale: saleWhere }, _sum: { amount: true }, _count: true }),
    prisma.$queryRaw<{ c: unknown }[]>(Prisma.sql`SELECT SUM(si."unitCost" * si.quantity) AS c FROM sale_items si JOIN sales s ON s.id = si."saleId"
      WHERE s."branchId" = ${branchId} AND s.status = 'COMPLETED' AND s."completedAt" >= ${start} AND s."completedAt" < ${end}`),
    prisma.$queryRaw<{ a: unknown; t: unknown; n: unknown }[]>(Prisma.sql`SELECT SUM(r.amount) AS a, SUM(r."taxAmount") AS t, COUNT(*) AS n FROM refunds r JOIN "returns" rt ON rt.id = r."returnId"
      WHERE rt."branchId" = ${branchId} AND r."processedAt" >= ${start} AND r."processedAt" < ${end}`),
    prisma.$queryRaw<{ c: unknown }[]>(Prisma.sql`SELECT SUM(ri."unitCost" * ri.quantity) AS c FROM return_items ri JOIN "returns" rt ON rt.id = ri."returnId"
      WHERE rt."branchId" = ${branchId} AND rt.status = 'APPROVED' AND ri."condition" = 'SELLABLE' AND rt."decidedAt" >= ${start} AND rt."decidedAt" < ${end}`),
    prisma.expense.aggregate({ where: { branchId, voidedAt: null, expenseDate: start }, _sum: { amount: true } }),
    prisma.stockTransfer.findMany({
      where: { AND: [{ OR: [{ fromBranchId: branchId }, { toBranchId: branchId }] },
        { OR: [{ requestedAt: { gte: start, lt: end } }, { approvedAt: { gte: start, lt: end } }, { dispatchedAt: { gte: start, lt: end } }, { receivedAt: { gte: start, lt: end } }, { status: { in: [...OPEN_STATUSES] } }] }] },
      include: { items: { include: { product: { select: { name: true } } } }, fromBranch: { select: { name: true } }, toBranch: { select: { name: true } } }, orderBy: { id: "desc" }, take: 100 }),
    prisma.branchDailyClosing.findUnique({ where: { branchId_closingDate: { branchId, closingDate: start } } }),
  ]);

  const inDay = (t: Date | null) => !!t && t >= start && t < end;
  const transferRows = transfers.map(t => ({
    reference: t.reference, from: t.fromBranch.name, to: t.toBranch.name, status: t.status,
    requestedToday: inDay(t.requestedAt), approvedToday: inDay(t.approvedAt), dispatchedToday: inDay(t.dispatchedAt), receivedToday: inDay(t.receivedAt),
    outstanding: (OPEN_STATUSES as readonly string[]).includes(t.status),
    items: t.items.map(i => ({ product: i.product.name, requested: i.requestedQty, dispatched: i.dispatchedQty, received: i.receivedQty, writtenOff: i.writtenOffQty, outstanding: i.dispatchedQty - i.receivedQty - i.writtenOffQty })),
  }));
  const inTransitUnits = transferRows.filter(t => t.status === "IN_TRANSIT" || t.status === "PARTIALLY_RECEIVED").reduce((n, t) => n + t.items.reduce((m, i) => m + i.outstanding, 0), 0);

  const fin = financials({ gross: d(agg._sum.subtotal), discounts: d(agg._sum.discountAmount), total: d(agg._sum.total), tax: d(agg._sum.taxAmount),
    refundTotal: d(refRow?.a), refundTax: d(refRow?.t), soldCost: d(cogsRow?.c), returnedCost: d(retRow?.c), expenses: d(exp._sum.amount) });
  const pm = (m: string) => f2(d(byMethod.find(x => x.method === m)?._sum.amount));

  return {
    branch, date, manualSalesAmount: closing?.salesAmount?.toFixed(2) ?? null,
    closing: closing ? { status: closing.status, closedAt: closing.closedAt, notes: closing.notes } : null,
    stock: { rows: stockRows, totals: { opening: sum("opening"), purchaseReceived: sum("purchaseReceived"), fromOtherBranches: sum("fromOtherBranches"), otherAdditions: sum("otherAdditions"),
      sellableReturns: sum("sellableReturns"), sold: sum("sold"), transferredOut: sum("transferredOut"), otherDeductions: sum("otherDeductions"), closing: sum("closing") }, matchesCurrentStock: matchesCurrent },
    sales: { transactions: agg._count, totalSales: f2(d(agg._sum.total)), cash: pm("CASH"), mobileMoney: pm("MOBILE_MONEY"), card: pm("CARD"), other: pm("OTHER"),
      discounts: f2(d(agg._sum.discountAmount)), taxes: f2(d(agg._sum.taxAmount)), refunds: f2(d(refRow?.a)), refundCount: Number(refRow?.n ?? 0) },
    financial: fin,
    transfers: { rows: transferRows, requested: transferRows.filter(t => t.requestedToday).length, approved: transferRows.filter(t => t.approvedToday).length,
      dispatched: transferRows.filter(t => t.dispatchedToday).length, received: transferRows.filter(t => t.receivedToday).length,
      outstanding: transferRows.filter(t => t.outstanding).length, stockInTransitUnits: inTransitUnits, discrepancies: transferRows.filter(t => t.items.some(i => i.writtenOff > 0)).length },
  };
}

export function buildDailySalesWeek(
  branches: { id: number; name: string }[],
  entries: { branchId: number; closingDate: Date; salesAmount: Prisma.Decimal }[],
  weekStart: string,
) {
  const start = dayStart(weekStart);
  const days = Array.from({ length: 7 }, (_, index) => {
    const date = new Date(start);
    date.setUTCDate(date.getUTCDate() + index);
    return date.toISOString().slice(0, 10);
  });
  const amounts = new Map(entries.map(entry => [
    `${entry.branchId}:${entry.closingDate.toISOString().slice(0, 10)}`,
    entry.salesAmount,
  ]));
  const branchRows = branches.map(branch => {
    const values = days.map(date => amounts.get(`${branch.id}:${date}`) ?? null);
    return {
      branchId: branch.id,
      branchName: branch.name,
      amounts: values.map(value => value?.toFixed(2) ?? null),
      total: f2(values.reduce<Dec>((sum, value) => sum.add(value ?? 0), new D(0))),
    };
  });
  const companyValues = days.map((date, index) => {
    const recorded = branchRows
      .map(branch => branch.amounts[index])
      .filter((amount): amount is string => amount !== null);
    return recorded.length ? recorded.reduce((sum, amount) => sum.add(amount), new D(0)) : null;
  });
  const weekEnd = new Date(start);
  weekEnd.setUTCDate(weekEnd.getUTCDate() + 6);

  return {
    weekStart,
    weekEnd: weekEnd.toISOString().slice(0, 10),
    days,
    branches: branchRows,
    company: {
      amounts: companyValues.map(value => value?.toFixed(2) ?? null),
      total: f2(companyValues.reduce<Dec>((sum, value) => sum.add(value ?? 0), new D(0))),
    },
  };
}

export async function dailySalesWeek(date: string) {
  const start = dayStart(date);
  start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
  const weekStart = start.toISOString().slice(0, 10);
  const weekEnd = new Date(start);
  weekEnd.setUTCDate(weekEnd.getUTCDate() + 6);
  const [branches, entries] = await Promise.all([
    prisma.branch.findMany({ select: { id: true, name: true }, orderBy: { id: "asc" } }),
    prisma.branchDailyClosing.findMany({
      where: { closingDate: { gte: start, lt: dayAfter(weekEnd.toISOString().slice(0, 10)) }, salesAmount: { not: null } },
      select: { branchId: true, closingDate: true, salesAmount: true },
    }),
  ]);
  return buildDailySalesWeek(
    branches,
    entries.filter((entry): entry is typeof entry & { salesAmount: Prisma.Decimal } => entry.salesAmount !== null),
    weekStart,
  );
}

export type DailySalesPeriod = "week" | "month" | "year";

type SalesPeriodColumn = { key: string; label: string };
type SalesPeriodEntry = { branchId: number; closingDate: Date; salesAmount: Prisma.Decimal };

function salesPeriodBounds(period: DailySalesPeriod, date: string) {
  const start = dayStart(date);
  if (period === "week") start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
  else if (period === "month") start.setUTCDate(1);
  else {
    start.setUTCMonth(0);
    start.setUTCDate(1);
  }

  const end = new Date(start);
  if (period === "week") end.setUTCDate(end.getUTCDate() + 7);
  else if (period === "month") end.setUTCMonth(end.getUTCMonth() + 1);
  else end.setUTCFullYear(end.getUTCFullYear() + 1);
  const endDate = new Date(end);
  endDate.setUTCDate(endDate.getUTCDate() - 1);

  const columns: SalesPeriodColumn[] = [];
  if (period === "year") {
    for (let month = 0; month < 12; month++) {
      const monthDate = new Date(start);
      monthDate.setUTCMonth(month);
      columns.push({ key: monthDate.toISOString().slice(0, 7), label: monthDate.toLocaleString("en", { month: "short", timeZone: "UTC" }) });
    }
  } else {
    for (let cursor = new Date(start); cursor < end; cursor.setUTCDate(cursor.getUTCDate() + 1)) {
      const key = cursor.toISOString().slice(0, 10);
      const label = period === "week"
        ? `${cursor.toLocaleString("en", { weekday: "short", timeZone: "UTC" })} ${key.slice(8)}`
        : key.slice(8);
      columns.push({ key, label });
    }
  }
  return { start, end, startDate: start.toISOString().slice(0, 10), endDate: endDate.toISOString().slice(0, 10), columns };
}

export function buildDailySalesPeriod(
  branches: { id: number; name: string }[],
  entries: SalesPeriodEntry[],
  period: DailySalesPeriod,
  date: string,
) {
  const bounds = salesPeriodBounds(period, date);
  const branchValues = new Map<number, Map<number, Dec>>();
  for (const entry of entries) {
    const dateKey = entry.closingDate.toISOString().slice(0, 10);
    const bucketKey = period === "year" ? dateKey.slice(0, 7) : dateKey;
    const columnIndex = bounds.columns.findIndex(column => column.key === bucketKey);
    if (columnIndex < 0) continue;
    let values = branchValues.get(entry.branchId);
    if (!values) {
      values = new Map();
      branchValues.set(entry.branchId, values);
    }
    values.set(columnIndex, (values.get(columnIndex) ?? new D(0)).add(entry.salesAmount));
  }

  const branchRows = branches.map(branch => {
    const values = branchValues.get(branch.id);
    const amounts = bounds.columns.map((_, index) => values?.get(index) ?? null);
    return {
      branchId: branch.id,
      branchName: branch.name,
      amounts: amounts.map(value => value?.toFixed(2) ?? null),
      total: f2(amounts.reduce<Dec>((sum, value) => sum.add(value ?? 0), new D(0))),
    };
  });
  const companyAmounts = bounds.columns.map((_, index) => {
    const recorded = branchRows
      .map(branch => branch.amounts[index])
      .filter((amount): amount is string => amount !== null);
    return recorded.length ? recorded.reduce((sum, amount) => sum.add(amount), new D(0)) : null;
  });

  return {
    period,
    startDate: bounds.startDate,
    endDate: bounds.endDate,
    columns: bounds.columns,
    branches: branchRows,
    company: {
      amounts: companyAmounts.map(value => value?.toFixed(2) ?? null),
      total: f2(companyAmounts.reduce<Dec>((sum, value) => sum.add(value ?? 0), new D(0))),
    },
  };
}

export async function dailySalesPeriod(period: DailySalesPeriod, date: string) {
  const bounds = salesPeriodBounds(period, date);
  const [branches, entries] = await Promise.all([
    prisma.branch.findMany({ select: { id: true, name: true }, orderBy: { id: "asc" } }),
    prisma.branchDailyClosing.findMany({
      where: { closingDate: { gte: bounds.start, lt: bounds.end }, salesAmount: { not: null } },
      select: { branchId: true, closingDate: true, salesAmount: true },
    }),
  ]);
  return buildDailySalesPeriod(
    branches,
    entries.filter((entry): entry is typeof entry & { salesAmount: Prisma.Decimal } => entry.salesAmount !== null),
    period,
    date,
  );
}

// ------------------------------------------------------------------ company report
export interface Filters { from: string; to: string; branchId?: number; sellerId?: number; productId?: number; categoryId?: number; paymentMethod?: string }

function saleCond(f: Filters): Prisma.Sql {
  const p: Prisma.Sql[] = [Prisma.sql`s.status = 'COMPLETED'`, Prisma.sql`s."completedAt" >= ${dayStart(f.from)}`, Prisma.sql`s."completedAt" < ${dayAfter(f.to)}`];
  if (f.branchId) p.push(Prisma.sql`s."branchId" = ${f.branchId}`);
  if (f.sellerId) p.push(Prisma.sql`s."sellerId" = ${f.sellerId}`);
  if (f.paymentMethod) p.push(Prisma.sql`EXISTS (SELECT 1 FROM payments pm WHERE pm."saleId" = s.id AND pm.status = 'SUCCESSFUL' AND pm.method = ${f.paymentMethod})`);
  if (f.productId || f.categoryId) p.push(Prisma.sql`EXISTS (SELECT 1 FROM sale_items sx JOIN products px ON px.id = sx."productId" WHERE sx."saleId" = s.id
      ${f.productId ? Prisma.sql`AND sx."productId" = ${f.productId}` : Prisma.empty} ${f.categoryId ? Prisma.sql`AND px."categoryId" = ${f.categoryId}` : Prisma.empty})`);
  return Prisma.join(p, " AND ");
}
const itemCond = (f: Filters) => Prisma.join([Prisma.sql`1 = 1`, ...(f.productId ? [Prisma.sql`si."productId" = ${f.productId}`] : []), ...(f.categoryId ? [Prisma.sql`pr."categoryId" = ${f.categoryId}`] : [])], " AND ");

export async function companyReport(f: Filters) {
  const itemLevel = !!(f.productId || f.categoryId);
  const cond = saleCond(f), from = dayStart(f.from), to = dayAfter(f.to);
  const branches = await prisma.branch.findMany({ where: f.branchId ? { id: f.branchId } : {}, select: { id: true, name: true, code: true }, orderBy: { id: "asc" } });
  const notes: string[] = [];

  const [byMethod, topProducts, series, sellers] = await Promise.all([
    prisma.$queryRaw<{ method: string; n: unknown; amt: unknown }[]>(Prisma.sql`SELECT p.method, COUNT(*) AS n, SUM(p.amount) AS amt FROM payments p JOIN sales s ON s.id = p."saleId" WHERE p.status = 'SUCCESSFUL' AND ${cond} GROUP BY p.method`),
    prisma.$queryRaw<{ productId: number; name: string; qty: unknown; rev: unknown }[]>(Prisma.sql`SELECT si."productId", si."productName" AS name, SUM(si.quantity) AS qty, SUM(si."lineTotal") AS rev
      FROM sale_items si JOIN sales s ON s.id = si."saleId" JOIN products pr ON pr.id = si."productId" WHERE ${cond} AND ${itemCond(f)} GROUP BY si."productId", si."productName" ORDER BY qty DESC LIMIT 10`),
    itemLevel
      ? prisma.$queryRaw<{ day: Date; rev: unknown; n: unknown }[]>(Prisma.sql`SELECT DATE(s."completedAt") AS day, SUM(si."lineTotal") AS rev, COUNT(DISTINCT s.id) AS n FROM sale_items si JOIN sales s ON s.id = si."saleId" JOIN products pr ON pr.id = si."productId"
          WHERE ${cond} AND ${itemCond(f)} GROUP BY DATE(s."completedAt") ORDER BY day`)
      : prisma.$queryRaw<{ day: Date; rev: unknown; n: unknown }[]>(Prisma.sql`SELECT DATE(s."completedAt") AS day, SUM(s.total - s."taxAmount") AS rev, COUNT(*) AS n FROM sales s WHERE ${cond} GROUP BY DATE(s."completedAt") ORDER BY day`),
    prisma.$queryRaw<{ sellerId: number; name: string; n: unknown; rev: unknown }[]>(Prisma.sql`SELECT s."sellerId", u.name, COUNT(*) AS n, SUM(s.total - s."taxAmount") AS rev FROM sales s JOIN users u ON u.id = s."sellerId" WHERE ${cond} GROUP BY s."sellerId", u.name ORDER BY rev DESC`),
  ]);

  let byBranch: Record<string, unknown>[];
  let totals: Record<string, unknown>;
  let bestBranch: { id: number; name: string; revenue: string } | null = null;

  if (itemLevel) {
    notes.push("Product or category filter is on: figures are item lines before discounts and tax. Refunds, expenses and net profit are not shown.");
    const rows = await prisma.$queryRaw<{ branchId: number; qty: unknown; rev: unknown; cost: unknown }[]>(Prisma.sql`SELECT s."branchId", SUM(si.quantity) AS qty, SUM(si."lineTotal") AS rev, SUM(si."unitCost" * si.quantity) AS cost
      FROM sale_items si JOIN sales s ON s.id = si."saleId" JOIN products pr ON pr.id = si."productId" WHERE ${cond} AND ${itemCond(f)} GROUP BY s."branchId"`);
    byBranch = branches.map(b => { const r = rows.find(x => x.branchId === b.id); const rev = d(r?.rev), cost = d(r?.cost); return { branchId: b.id, branchName: b.name, units: Number(r?.qty ?? 0), revenue: f2(rev), cogs: f2(cost), grossProfit: f2(rev.sub(cost)) }; });
    const rev = rows.reduce((s, r) => s.add(d(r.rev)), new D(0)), cost = rows.reduce((s, r) => s.add(d(r.cost)), new D(0));
    totals = { units: rows.reduce((n, r) => n + Number(r.qty), 0), revenue: f2(rev), cogs: f2(cost), grossProfit: f2(rev.sub(cost)) };
  } else {
    const [sales, cogs, refunds, returned, expenses] = await Promise.all([
      prisma.$queryRaw<{ branchId: number; n: unknown; gross: unknown; disc: unknown; tax: unknown; total: unknown }[]>(Prisma.sql`SELECT s."branchId", COUNT(*) AS n, SUM(s.subtotal) AS gross, SUM(s."discountAmount") AS disc, SUM(s."taxAmount") AS tax, SUM(s.total) AS total FROM sales s WHERE ${cond} GROUP BY s."branchId"`),
      prisma.$queryRaw<{ branchId: number; c: unknown }[]>(Prisma.sql`SELECT s."branchId", SUM(si."unitCost" * si.quantity) AS c FROM sales s JOIN sale_items si ON si."saleId" = s.id WHERE ${cond} GROUP BY s."branchId"`),
      prisma.$queryRaw<{ branchId: number; a: unknown; t: unknown }[]>(Prisma.sql`SELECT rt."branchId", SUM(r.amount) AS a, SUM(r."taxAmount") AS t FROM refunds r JOIN "returns" rt ON rt.id = r."returnId" JOIN sales s ON s.id = r."saleId"
        WHERE r."processedAt" >= ${from} AND r."processedAt" < ${to} ${f.branchId ? Prisma.sql`AND rt."branchId" = ${f.branchId}` : Prisma.empty} ${f.sellerId ? Prisma.sql`AND s."sellerId" = ${f.sellerId}` : Prisma.empty}
        ${f.paymentMethod ? Prisma.sql`AND EXISTS (SELECT 1 FROM payments pm WHERE pm."saleId" = s.id AND pm.status = 'SUCCESSFUL' AND pm.method = ${f.paymentMethod})` : Prisma.empty} GROUP BY rt."branchId"`),
      prisma.$queryRaw<{ branchId: number; c: unknown }[]>(Prisma.sql`SELECT rt."branchId", SUM(ri."unitCost" * ri.quantity) AS c FROM return_items ri JOIN "returns" rt ON rt.id = ri."returnId" JOIN sales s ON s.id = rt."saleId"
        WHERE rt.status = 'APPROVED' AND ri."condition" = 'SELLABLE' AND rt."decidedAt" >= ${from} AND rt."decidedAt" < ${to} ${f.branchId ? Prisma.sql`AND rt."branchId" = ${f.branchId}` : Prisma.empty} ${f.sellerId ? Prisma.sql`AND s."sellerId" = ${f.sellerId}` : Prisma.empty}
        ${f.paymentMethod ? Prisma.sql`AND EXISTS (SELECT 1 FROM payments pm WHERE pm."saleId" = s.id AND pm.status = 'SUCCESSFUL' AND pm.method = ${f.paymentMethod})` : Prisma.empty} GROUP BY rt."branchId"`),
      prisma.expense.groupBy({ by: ["branchId"], where: { voidedAt: null, expenseDate: { gte: from, lt: to }, ...(f.branchId && { branchId: f.branchId }) }, _sum: { amount: true } }),
    ]);
    const showExpenses = !f.sellerId && !f.paymentMethod;
    if (!showExpenses) notes.push("Expenses belong to a branch, not to a seller or payment method, so expenses and net profit are hidden while those filters are on.");

    let tG = new D(0), tD = new D(0), tT = new D(0), tTax = new D(0), tRT = new D(0), tRTax = new D(0), tSC = new D(0), tRC = new D(0), tE = new D(0), tN = 0;
    byBranch = branches.map(b => {
      const s = sales.find(x => x.branchId === b.id);
      const g = d(s?.gross), di = d(s?.disc), tot = d(s?.total), tax = d(s?.tax), rf = d(refunds.find(x => x.branchId === b.id)?.a), rtx = d(refunds.find(x => x.branchId === b.id)?.t);
      const sc = d(cogs.find(x => x.branchId === b.id)?.c), rc = d(returned.find(x => x.branchId === b.id)?.c), ex = d(expenses.find(x => x.branchId === b.id)?._sum.amount);
      tG = tG.add(g); tD = tD.add(di); tT = tT.add(tot); tTax = tTax.add(tax); tRT = tRT.add(rf); tRTax = tRTax.add(rtx); tSC = tSC.add(sc); tRC = tRC.add(rc); tE = tE.add(ex); tN += Number(s?.n ?? 0);
      const fin = financials({ gross: g, discounts: di, total: tot, tax, refundTotal: rf, refundTax: rtx, soldCost: sc, returnedCost: rc, expenses: showExpenses ? ex : null });
      return { branchId: b.id, branchName: b.name, transactions: Number(s?.n ?? 0), ...fin };
    });
    totals = { transactions: tN, ...financials({ gross: tG, discounts: tD, total: tT, tax: tTax, refundTotal: tRT, refundTax: tRTax, soldCost: tSC, returnedCost: tRC, expenses: showExpenses ? tE : null }) };
    const best = [...byBranch].sort((a, b) => Number(b.revenue) - Number(a.revenue))[0];
    if (best && Number(best.revenue) > 0) bestBranch = { id: best.branchId as number, name: best.branchName as string, revenue: best.revenue as string };
  }

  // Inventory position (a snapshot of now, not filtered by date)
  const inv = await prisma.$queryRaw<{ branchId: number; units: unknown; dmg: unknown; value: unknown; outc: unknown; lowc: unknown }[]>(Prisma.sql`
    SELECT bi."branchId", SUM(bi.quantity) AS units, SUM(bi."damagedQty") AS dmg, SUM(bi.quantity * p."costPrice") AS value,
           COUNT(*) FILTER (WHERE bi.quantity = 0) AS outc,
           COUNT(*) FILTER (WHERE bi.quantity > 0 AND bi.quantity <= p."minStockLevel") AS lowc
    FROM branch_inventory bi JOIN products p ON p.id = bi."productId"
    ${f.branchId ? Prisma.sql`WHERE bi."branchId" = ${f.branchId}` : Prisma.empty}
    GROUP BY bi."branchId"`);
  const transit = await inTransitTotals();
  const invBranches = branches.map(b => { const r = inv.find(x => x.branchId === b.id); return { branchId: b.id, branchName: b.name, units: Number(r?.units ?? 0), damaged: Number(r?.dmg ?? 0), value: f2(d(r?.value)), outOfStock: Number(r?.outc ?? 0), lowStock: Number(r?.lowc ?? 0) }; });
  const invUnits = invBranches.reduce((n, b) => n + b.units + b.damaged, 0);

  const tr = await prisma.stockTransfer.findMany({
    where: { requestedAt: { gte: from, lt: to }, ...(f.branchId && { OR: [{ fromBranchId: f.branchId }, { toBranchId: f.branchId }] }) },
    include: { items: true, fromBranch: { select: { name: true } }, toBranch: { select: { name: true } } }, orderBy: { id: "desc" }, take: 200 });
  const count = (s: string) => tr.filter(t => t.status === s).length;

  return {
    filters: f, itemLevel, notes, totals, byBranch, bestBranch,
    byDay: series.map(r => ({ date: new Date(r.day).toISOString().slice(0, 10), revenue: f2(d(r.rev)), transactions: Number(r.n) })),
    byPaymentMethod: byMethod.map(m => ({ method: m.method, transactions: Number(m.n), amount: f2(d(m.amt)) })),
    topProducts: topProducts.map(p => ({ productId: p.productId, name: p.name, units: Number(p.qty), revenue: f2(d(p.rev)) })),
    sellers: sellers.map(s => ({ sellerId: s.sellerId, name: s.name, transactions: Number(s.n), revenue: f2(d(s.rev)) })),
    inventory: { branches: invBranches, units: invUnits, inTransitUnits: transit.units, inTransitValue: transit.value, companyUnits: invUnits + transit.units,
      lowStock: invBranches.reduce((n, b) => n + b.lowStock, 0), outOfStock: invBranches.reduce((n, b) => n + b.outOfStock, 0) },
    transfers: { requested: tr.length, pendingApproval: count("PENDING_APPROVAL"), approved: count("APPROVED"), inTransit: count("IN_TRANSIT") + count("PARTIALLY_RECEIVED"),
      received: count("RECEIVED"), rejected: count("REJECTED"), cancelled: count("CANCELLED"), discrepancies: count("DISCREPANCY_REPORTED"),
      writtenOffUnits: tr.reduce((n, t) => n + t.items.reduce((m, i) => m + i.writtenOffQty, 0), 0), outstanding: tr.filter(t => (OPEN_STATUSES as readonly string[]).includes(t.status)).length,
      recent: tr.slice(0, 10).map(t => ({ reference: t.reference, from: t.fromBranch.name, to: t.toBranch.name, status: t.status, units: t.items.reduce((n, i) => n + i.requestedQty, 0), requestedAt: t.requestedAt })) },
  };
}
