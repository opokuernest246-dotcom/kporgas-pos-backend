import { Prisma } from "@prisma/client";
import { prisma } from "../../config/db.js";
import { pageMeta } from "../../utils/pagination.js";
import { dayAfter, dayStart, todayStr } from "./reports.service.js";

const D = Prisma.Decimal;

export interface StockAuditFilters {
  from: string;
  to: string;
  branchId?: number;
  categoryId?: number;
  search?: string;
  page: number;
  pageSize: number;
}

type StockAuditRow = {
  branchId: number;
  branchName: string;
  productId: number;
  productName: string;
  categoryId: number;
  categoryName: string;
  isActive: boolean;
  opening: number;
  purchaseReceived: number;
  fromOtherBranches: number;
  otherAdditions: number;
  sellableReturns: number;
  sold: number;
  transferredOut: number;
  otherDeductions: number;
  closing: number;
  leftNow: number;
  reservedQty: number;
  damagedQty: number;
  matchesLive: boolean | null;
  unitsInTransit: number;
  costPrice: string;
  sellingPrice: string;
  valueAtCost: string;
};

const quantityKeys = [
  "opening", "purchaseReceived", "fromOtherBranches", "otherAdditions", "sellableReturns", "sold",
  "transferredOut", "otherDeductions", "closing", "leftNow", "reservedQty", "damagedQty", "unitsInTransit",
] as const;
type QuantityKey = typeof quantityKeys[number];

function totals(rows: StockAuditRow[]) {
  const quantities = Object.fromEntries(quantityKeys.map(key => [
    key, rows.reduce((sum, row) => sum + row[key], 0),
  ])) as Record<QuantityKey, number>;
  const valueAtCost = rows.reduce((sum, row) => sum.add(row.valueAtCost), new D(0));
  return {
    ...quantities,
    received: quantities.purchaseReceived + quantities.fromOtherBranches + quantities.sellableReturns,
    valueAtCost: valueAtCost.toFixed(2),
    mismatchCount: rows.filter(row => row.matchesLive === false).length,
  };
}

/** Reconciles stock movements with the current live inventory without changing stock. */
export async function stockAudit(filters: StockAuditFilters) {
  const from = dayStart(filters.from), to = dayAfter(filters.to);
  const productWhere: Prisma.ProductWhereInput = {
    ...(filters.categoryId ? { categoryId: filters.categoryId } : {}),
    ...(filters.search ? { name: { contains: filters.search, mode: "insensitive" } } : {}),
  };
  const [total, allBranches, products] = await Promise.all([
    prisma.product.count({ where: productWhere }),
    prisma.branch.findMany({ select: { id: true, name: true }, orderBy: { id: "asc" } }),
    prisma.product.findMany({
      where: productWhere, orderBy: [{ name: "asc" }, { id: "asc" }],
      skip: (filters.page - 1) * filters.pageSize, take: filters.pageSize,
      select: { id: true, name: true, categoryId: true, category: { select: { name: true } }, costPrice: true, sellingPrice: true, isActive: true },
    }),
  ]);
  const branches = filters.branchId ? allBranches.filter(branch => branch.id === filters.branchId) : allBranches;
  const productIds = products.map(product => product.id);

  let openingRows: { branchId: number; productId: number; qty: unknown }[] = [];
  let movementRows: { branchId: number; productId: number; type: string; sgn: unknown; qty: unknown }[] = [];
  let inventoryRows: { branchId: number; productId: number; quantity: number; reservedQty: number; damagedQty: number }[] = [];
  let transitRows: { branchId: number; productId: number; units: unknown }[] = [];
  if (productIds.length && allBranches.length) {
    [openingRows, movementRows, inventoryRows, transitRows] = await Promise.all([
      prisma.$queryRaw<{ branchId: number; productId: number; qty: unknown }[]>(Prisma.sql`
        SELECT "branchId", "productId", SUM("quantityChange") AS qty
        FROM stock_movements
        WHERE "createdAt" < ${from} AND "productId" IN (${Prisma.join(productIds)})
        GROUP BY "branchId", "productId"`),
      prisma.$queryRaw<{ branchId: number; productId: number; type: string; sgn: unknown; qty: unknown }[]>(Prisma.sql`
        SELECT "branchId", "productId", "type", SIGN("quantityChange") AS sgn, SUM("quantityChange") AS qty
        FROM stock_movements
        WHERE "createdAt" >= ${from} AND "createdAt" < ${to} AND "productId" IN (${Prisma.join(productIds)})
        GROUP BY "branchId", "productId", "type", SIGN("quantityChange")`),
      prisma.branchInventory.findMany({
        where: { productId: { in: productIds } },
        select: { branchId: true, productId: true, quantity: true, reservedQty: true, damagedQty: true },
      }),
      prisma.$queryRaw<{ branchId: number; productId: number; units: unknown }[]>(Prisma.sql`
        SELECT t."toBranchId" AS "branchId", i."productId",
               SUM(i."dispatchedQty" - i."receivedQty" - i."writtenOffQty") AS units
        FROM stock_transfer_items i
        JOIN stock_transfers t ON t.id = i."transferId"
        WHERE t.status IN ('IN_TRANSIT', 'PARTIALLY_RECEIVED') AND i."productId" IN (${Prisma.join(productIds)})
        GROUP BY t."toBranchId", i."productId"`),
    ]);
  }

  const keyOf = (branchId: number, productId: number) => `${branchId}:${productId}`;
  const rowsByKey = new Map<string, StockAuditRow>();
  for (const branch of allBranches) {
    for (const product of products) {
      rowsByKey.set(keyOf(branch.id, product.id), {
        branchId: branch.id, branchName: branch.name, productId: product.id, productName: product.name,
        categoryId: product.categoryId, categoryName: product.category.name, isActive: product.isActive,
        opening: 0, purchaseReceived: 0, fromOtherBranches: 0, otherAdditions: 0, sellableReturns: 0,
        sold: 0, transferredOut: 0, otherDeductions: 0, closing: 0, leftNow: 0, reservedQty: 0, damagedQty: 0,
        matchesLive: null, unitsInTransit: 0, costPrice: product.costPrice.toFixed(2),
        sellingPrice: product.sellingPrice.toFixed(2), valueAtCost: "0.00",
      });
    }
  }
  for (const movement of openingRows) {
    const row = rowsByKey.get(keyOf(movement.branchId, movement.productId));
    if (row) row.opening = Number(movement.qty);
  }
  for (const movement of movementRows) {
    const row = rowsByKey.get(keyOf(movement.branchId, movement.productId));
    if (!row) continue;
    const quantity = Number(movement.qty);
    if (movement.type === "PURCHASE_RECEIVED") row.purchaseReceived += quantity;
    else if (movement.type === "TRANSFER_RECEIVED") row.fromOtherBranches += quantity;
    else if (movement.type === "RETURN") row.sellableReturns += quantity;
    else if (movement.type === "SALE") row.sold -= quantity;
    else if (movement.type === "TRANSFER_DISPATCHED") row.transferredOut -= quantity;
    else if (quantity > 0) row.otherAdditions += quantity;
    else row.otherDeductions -= quantity;
  }
  for (const stock of inventoryRows) {
    const row = rowsByKey.get(keyOf(stock.branchId, stock.productId));
    if (row) {
      row.leftNow = stock.quantity;
      row.reservedQty = stock.reservedQty;
      row.damagedQty = stock.damagedQty;
    }
  }
  for (const transit of transitRows) {
    const row = rowsByKey.get(keyOf(transit.branchId, transit.productId));
    if (row) row.unitsInTransit = Number(transit.units);
  }

  const compareLive = filters.to >= todayStr();
  const allRows = [...rowsByKey.values()].map(row => {
    const closing = row.opening + row.purchaseReceived + row.fromOtherBranches + row.otherAdditions + row.sellableReturns
      - row.sold - row.transferredOut - row.otherDeductions;
    return {
      ...row, closing, matchesLive: compareLive ? closing === row.leftNow : null,
      valueAtCost: new D(row.costPrice).mul(row.leftNow).toFixed(2),
    };
  });
  const rows = filters.branchId ? allRows.filter(row => row.branchId === filters.branchId) : allRows;
  const branchTotals = branches.map(branch => ({
    branchId: branch.id, branchName: branch.name,
    ...totals(rows.filter(row => row.branchId === branch.id)),
  }));
  const productTotals = products.map(product => {
    const productRows = allRows.filter(row => row.productId === product.id);
    const sums = totals(productRows);
    return {
      productId: product.id, productName: product.name, categoryId: product.categoryId, categoryName: product.category.name,
      received: sums.purchaseReceived + sums.fromOtherBranches + sums.sellableReturns,
      sold: sums.sold, transferredOut: sums.transferredOut, leftNow: sums.leftNow,
      unitsInTransit: sums.unitsInTransit, valueAtCost: sums.valueAtCost,
    };
  });

  return {
    filters: {
      from: filters.from, to: filters.to, branchId: filters.branchId ?? null,
      categoryId: filters.categoryId ?? null, search: filters.search ?? "",
    },
    branches, rows, branchTotals, productTotals, grandTotals: totals(rows),
    ...pageMeta(filters.page, filters.pageSize, total),
  };
}
