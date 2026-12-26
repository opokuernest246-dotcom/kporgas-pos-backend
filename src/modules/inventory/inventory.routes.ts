import { Prisma } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/db.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { audit } from "../../utils/audit.js";
import { badRequest, conflict, notFound } from "../../utils/errors.js";
import { pageMeta, pageQuery } from "../../utils/pagination.js";
import { addStockSchema, adjustStockSchema, damageStockSchema, distributionQuery, distributeStockSchema, inventoryQuery, manualStockSaleSchema, movementsQuery } from "./inventory.schemas.js";
import { applyStockChange, dispatchReservedStock, lockStock, reserveStock } from "./stock.service.js";
import { inTransitTotals } from "../transfers/transit.js";

export const inventoryRouter = Router();
inventoryRouter.use(requireAuth);

const num = (v: unknown) => Number(v ?? 0);
const money2 = (v: unknown) => new Prisma.Decimal(String(v ?? 0)).toFixed(2);

interface Row {
  id: number; branchId: number; branchName: string; productId: number; productName: string; categoryName: string;
  quantity: number; reservedQty: number; damagedQty: number; minStockLevel: number; isActive: boolean;
  costPrice: Prisma.Decimal; sellingPrice: Prisma.Decimal;
}

const state = (r: { quantity: number; minStockLevel: number }) =>
  r.quantity === 0 ? "OUT" : r.quantity <= r.minStockLevel ? "LOW" : "OK";

// Stock list. Manager: any branch or all. Seller: always their own branch, active products only, no cost data.
inventoryRouter.get("/", asyncHandler(async (req, res) => {
  const user = req.auth!.user;
  const isManager = user.role === "MANAGER";
  const { page, pageSize } = pageQuery.parse(req.query);
  const q = inventoryQuery.parse(req.query);
  const branchId = isManager ? q.branchId : (user.branchId ?? -1);

  const where: Prisma.Sql[] = [];
  if (branchId) where.push(Prisma.sql`bi."branchId" = ${branchId}`);
  if (q.search) where.push(Prisma.sql`p.name LIKE ${"%" + q.search + "%"}`);
  if (q.categoryId) where.push(Prisma.sql`p."categoryId" = ${q.categoryId}`);
  if (q.status === "out") where.push(Prisma.sql`bi.quantity = 0`);
  if (q.status === "low") where.push(Prisma.sql`bi.quantity > 0 AND bi.quantity <= p."minStockLevel"`);
  if (!isManager) where.push(Prisma.sql`p."isActive" = TRUE`);
  const whereSql = where.length ? Prisma.sql`WHERE ${Prisma.join(where, " AND ")}` : Prisma.empty;
  const from = Prisma.sql`FROM branch_inventory bi
    JOIN products p ON p.id = bi."productId" JOIN branches b ON b.id = bi."branchId" JOIN categories c ON c.id = p."categoryId"`;

  const [[count], rows] = await Promise.all([
    prisma.$queryRaw<{ n: bigint }[]>(Prisma.sql`SELECT COUNT(*) AS n ${from} ${whereSql}`),
    prisma.$queryRaw<Row[]>(Prisma.sql`
      SELECT bi.id, bi."branchId", b.name AS "branchName", bi."productId", p.name AS "productName", c.name AS "categoryName",
             bi.quantity, bi."reservedQty", bi."damagedQty", p."minStockLevel", p."isActive", p."costPrice", p."sellingPrice"
      ${from} ${whereSql} ORDER BY p.name ASC, bi."branchId" ASC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`),
  ]);

  const items = rows.map(r => {
    const base = {
      id: r.id, branchId: r.branchId, branchName: r.branchName, productId: r.productId, productName: r.productName,
      categoryName: r.categoryName, quantity: r.quantity, available: r.quantity - r.reservedQty,
      minStockLevel: r.minStockLevel, state: state(r), sellingPrice: money2(r.sellingPrice),
    };
    if (!isManager) return { ...base, receivedQty: 0, soldQty: 0 };
    return { ...base, reservedQty: r.reservedQty, damagedQty: r.damagedQty, isActive: !!r.isActive,
      costPrice: money2(r.costPrice), stockValue: money2(new Prisma.Decimal(String(r.costPrice)).mul(r.quantity)) };
  });
  if (!isManager && items.length) {
    const movementRows = await prisma.stockMovement.findMany({
      where: {
        branchId,
        productId: { in: items.map(item => item.productId) },
        type: { in: ["INITIAL_STOCK", "PURCHASE_RECEIVED", "TRANSFER_RECEIVED", "RETURN", "SALE"] },
      },
      select: { productId: true, type: true, quantityChange: true },
    });
    const totals = new Map<number, { receivedQty: number; soldQty: number }>();
    for (const movement of movementRows) {
      const current = totals.get(movement.productId) ?? { receivedQty: 0, soldQty: 0 };
      if (movement.type === "SALE") current.soldQty += Math.abs(movement.quantityChange);
      else current.receivedQty += movement.quantityChange;
      totals.set(movement.productId, current);
    }
    return res.json({
      items: items.map(item => ({
        ...item,
        receivedQty: totals.get(item.productId)?.receivedQty ?? 0,
        soldQty: totals.get(item.productId)?.soldQty ?? 0,
      })),
      ...pageMeta(page, pageSize, num(count?.n)),
    });
  }
  res.json({ items, ...pageMeta(page, pageSize, num(count?.n)) });
}));

inventoryRouter.get("/company", requireRole("MANAGER"), asyncHandler(async (req, res) => {
  const { page, pageSize } = pageQuery.parse(req.query);
  const q = inventoryQuery.parse(req.query);
  const quantityForLevel = q.branchId
    ? Prisma.sql`SUM(CASE WHEN bi."branchId" = ${q.branchId} THEN bi.quantity ELSE 0 END)`
    : Prisma.sql`SUM(bi.quantity)`;
  const filters = [
    ...(q.search ? [Prisma.sql`p.name ILIKE ${"%" + q.search + "%"}`] : []),
    ...(q.categoryId ? [Prisma.sql`p."categoryId" = ${q.categoryId}`] : []),
  ];
  const where = filters.length ? Prisma.sql`WHERE ${Prisma.join(filters, " AND ")}` : Prisma.empty;
  const having = q.status === "out"
    ? Prisma.sql`HAVING ${quantityForLevel} = 0`
    : q.status === "low"
      ? Prisma.sql`HAVING ${quantityForLevel} > 0 AND ${quantityForLevel} <= p."minStockLevel"`
      : Prisma.empty;
  const from = Prisma.sql`
    FROM products p
    JOIN branch_inventory bi ON bi."productId" = p.id
    JOIN categories c ON c.id = p."categoryId"`;
  const [[count], rows] = await Promise.all([
    prisma.$queryRaw<{ n: bigint }[]>(Prisma.sql`
      SELECT COUNT(*) AS n FROM (
        SELECT p.id ${from} ${where} GROUP BY p.id, p."minStockLevel" ${having}
      ) company_products`),
    prisma.$queryRaw<{
      productId: number; productName: string; categoryName: string; quantity: number | bigint;
      damagedQty: number | bigint; minStockLevel: number; sellingPrice: Prisma.Decimal; stockValue: Prisma.Decimal; isActive: boolean;
    }[]>(Prisma.sql`
      SELECT p.id AS "productId", p.name AS "productName", c.name AS "categoryName",
             SUM(bi.quantity) AS quantity, SUM(bi."damagedQty") AS "damagedQty",
             p."minStockLevel", p."sellingPrice",
             SUM(bi.quantity * p."costPrice") AS "stockValue", p."isActive"
      ${from} ${where}
      GROUP BY p.id, p.name, c.name, p."minStockLevel", p."sellingPrice", p."isActive", p."costPrice"
      ${having}
      ORDER BY p.name ASC
      LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`),
  ]);
  const productIds = rows.map(row => row.productId);
  const branchStocks = productIds.length ? await prisma.branchInventory.findMany({
    where: { productId: { in: productIds } },
    select: { id: true, productId: true, branchId: true, quantity: true, reservedQty: true, damagedQty: true,
      branch: { select: { name: true } } },
    orderBy: [{ productId: "asc" }, { branchId: "asc" }],
  }) : [];
  const branchesByProduct = new Map<number, typeof branchStocks>();
  for (const stock of branchStocks) {
    const items = branchesByProduct.get(stock.productId) ?? [];
    items.push(stock);
    branchesByProduct.set(stock.productId, items);
  }
  res.json({
    items: rows.map(row => ({
      ...row,
      quantity: num(row.quantity),
      damagedQty: num(row.damagedQty),
      branchQuantity: num(branchesByProduct.get(row.productId)?.find(stock => stock.branchId === q.branchId)?.quantity),
      branchReservedQty: num(branchesByProduct.get(row.productId)?.find(stock => stock.branchId === q.branchId)?.reservedQty),
      branchDamagedQty: num(branchesByProduct.get(row.productId)?.find(stock => stock.branchId === q.branchId)?.damagedQty),
      state: state({
        quantity: q.branchId
          ? num(branchesByProduct.get(row.productId)?.find(stock => stock.branchId === q.branchId)?.quantity)
          : num(row.quantity),
        minStockLevel: row.minStockLevel,
      }),
      sellingPrice: money2(row.sellingPrice),
      stockValue: money2(row.stockValue),
      isActive: !!row.isActive,
      branches: (branchesByProduct.get(row.productId) ?? []).map(stock => ({
        id: stock.id, branchId: stock.branchId, branchName: stock.branch.name, quantity: stock.quantity,
        reservedQty: stock.reservedQty, damagedQty: stock.damagedQty,
      })),
    })),
    ...pageMeta(page, pageSize, num(count?.n)),
  });
}));

// Company and per-branch totals. Valuation = sellable units x current cost price (damaged units excluded).
inventoryRouter.get("/summary", requireRole("MANAGER"), asyncHandler(async (_req, res) => {
  const rows = await prisma.$queryRaw<{
    branchId: number; branchName: string; units: unknown; damaged: unknown; value: unknown;
    sellingValue: unknown; profit: unknown; outCount: unknown; lowCount: unknown;
  }[]>(Prisma.sql`
    SELECT bi."branchId", b.name AS "branchName",
           SUM(bi.quantity) AS units, SUM(bi."damagedQty") AS damaged,
           SUM(bi.quantity * p."costPrice") AS value,
           SUM(bi.quantity * p."sellingPrice") AS "sellingValue",
           SUM(bi.quantity * (p."sellingPrice" - p."costPrice")) AS profit,
           COUNT(*) FILTER (WHERE bi.quantity = 0) AS "outCount",
           COUNT(*) FILTER (WHERE bi.quantity > 0 AND bi.quantity <= p."minStockLevel") AS "lowCount"
    FROM branch_inventory bi
    JOIN products p ON p.id = bi."productId"
    JOIN branches b ON b.id = bi."branchId"
    GROUP BY bi."branchId", b.name
    ORDER BY bi."branchId"`);
  const branches = rows.map(r => ({ branchId: r.branchId, branchName: r.branchName, units: num(r.units), damaged: num(r.damaged),
    value: money2(r.value), sellingValue: money2(r.sellingValue), profit: money2(r.profit),
    outOfStock: num(r.outCount), lowStock: num(r.lowCount) }));
  const total = branches.reduce((a, b) => ({
    units: a.units + b.units, damaged: a.damaged + b.damaged,
    value: a.value.add(b.value), sellingValue: a.sellingValue.add(new Prisma.Decimal(b.sellingValue)),
    profit: a.profit.add(new Prisma.Decimal(b.profit)),
    outOfStock: a.outOfStock + b.outOfStock, lowStock: a.lowStock + b.lowStock,
  }), { units: 0, damaged: 0, value: new Prisma.Decimal(0), sellingValue: new Prisma.Decimal(0),
    profit: new Prisma.Decimal(0), outOfStock: 0, lowStock: 0 });
  const transit = await inTransitTotals();
  // Company position = branch stock + damaged + goods in transit. Transit is counted once, never at both branches.
  res.json({ total: { ...total, value: total.value.toFixed(2), sellingValue: total.sellingValue.toFixed(2),
    profit: total.profit.toFixed(2), inTransitUnits: transit.units, inTransitValue: transit.value,
    companyUnits: total.units + total.damaged + transit.units, companyValue: total.value.add(transit.value).toFixed(2),
    companySellingValue: total.sellingValue.toFixed(2), companyProfit: total.profit.toFixed(2) }, branches });
}));
// Product x branch comparison.
inventoryRouter.get("/matrix", requireRole("MANAGER"), asyncHandler(async (req, res) => {
  const { page, pageSize } = pageQuery.parse(req.query);
  const q = inventoryQuery.parse(req.query);
  const where: Prisma.ProductWhereInput = { isActive: true, ...(q.search && { name: { contains: q.search } }), ...(q.categoryId && { categoryId: q.categoryId }) };
  const branches = await prisma.branch.findMany({ where: { isActive: true }, select: { id: true, name: true, code: true }, orderBy: { id: "asc" } });
  const ids = new Set(branches.map(b => b.id));
  const [total, products] = await Promise.all([
    prisma.product.count({ where }),
    prisma.product.findMany({
      where, orderBy: { name: "asc" }, skip: (page - 1) * pageSize, take: pageSize,
      select: { id: true, name: true, minStockLevel: true, category: { select: { name: true } },
        inventory: { select: { branchId: true, quantity: true } } },
    }),
  ]);
  const rows = products.map(p => {
    const stock: Record<number, number> = {};
    for (const i of p.inventory) if (ids.has(i.branchId)) stock[i.branchId] = i.quantity;
    return { productId: p.id, name: p.name, category: p.category.name, minStockLevel: p.minStockLevel, stock,
      total: Object.values(stock).reduce((a, b) => a + b, 0) };
  });
  res.json({ branches, rows, ...pageMeta(page, pageSize, total) });
}));

inventoryRouter.get("/movements", requireRole("MANAGER"), asyncHandler(async (req, res) => {
  const { page, pageSize } = pageQuery.parse(req.query);
  const q = movementsQuery.parse(req.query);
  const where: Prisma.StockMovementWhereInput = {
    ...(q.branchId && { branchId: q.branchId }), ...(q.productId && { productId: q.productId }), ...(q.type && { type: q.type }),
    ...((q.from || q.to) && { createdAt: {
      ...(q.from && { gte: new Date(`${q.from}T00:00:00.000Z`) }),
      ...(q.to && { lt: new Date(new Date(`${q.to}T00:00:00.000Z`).getTime() + 86_400_000) }),
    } }),
  };
  const [total, rows] = await Promise.all([
    prisma.stockMovement.count({ where }),
    prisma.stockMovement.findMany({
      where, orderBy: { id: "desc" }, skip: (page - 1) * pageSize, take: pageSize,
      include: { branch: { select: { name: true } }, product: { select: { name: true } }, createdBy: { select: { name: true } } },
    }),
  ]);
  res.json({ movements: rows.map(m => ({
    id: m.id.toString(), createdAt: m.createdAt, type: m.type, quantityChange: m.quantityChange, balanceAfter: m.balanceAfter,
    referenceType: m.referenceType, referenceId: m.referenceId, branchId: m.branchId, branchName: m.branch.name,
    productId: m.productId, productName: m.product.name, createdBy: m.createdBy?.name ?? null,
  })), ...pageMeta(page, pageSize, total) });
}));

inventoryRouter.get("/distributions", requireRole("MANAGER"), asyncHandler(async (req, res) => {
  const { page, pageSize } = pageQuery.parse(req.query);
  const q = distributionQuery.parse(req.query);
  const where: Prisma.StockTransferItemWhereInput = {
    dispatchedQty: { gt: 0 },
    ...(q.productId && { productId: q.productId }),
    transfer: {
      ...(q.branchId && { toBranchId: q.branchId }),
      ...((q.from || q.to) ? { dispatchedAt: {
        ...(q.from && { gte: new Date(`${q.from}T00:00:00.000Z`) }),
        ...(q.to && { lt: new Date(new Date(`${q.to}T00:00:00.000Z`).getTime() + 86_400_000) }),
      } } : {}),
    },
  };
  const [total, rows] = await Promise.all([
    prisma.stockTransferItem.count({ where }),
    prisma.stockTransferItem.findMany({
      where, orderBy: [{ transfer: { dispatchedAt: "desc" } }, { id: "desc" }],
      skip: (page - 1) * pageSize, take: pageSize,
      include: {
        product: { select: { name: true } },
        transfer: {
          select: {
            id: true, reference: true, status: true, dispatchedAt: true,
            fromBranch: { select: { name: true } }, toBranch: { select: { id: true, name: true } },
          },
        },
      },
    }),
  ]);
  res.json({
    distributions: rows.map(row => ({
      id: row.id, transferId: row.transfer.id, reference: row.transfer.reference, status: row.transfer.status,
      dispatchedAt: row.transfer.dispatchedAt, productId: row.productId, productName: row.product.name,
      fromBranchName: row.transfer.fromBranch.name, toBranchId: row.transfer.toBranch.id,
      toBranchName: row.transfer.toBranch.name, quantity: row.dispatchedQty, receivedQty: row.receivedQty,
    })),
    ...pageMeta(page, pageSize, total),
  });
}));

inventoryRouter.post("/manual-sales", requireRole("MANAGER"), validateBody(manualStockSaleSchema), asyncHandler(async (req, res) => {
  const body = req.body as ReturnType<typeof manualStockSaleSchema.parse>;
  const userId = req.auth!.user.id;
  const requestFingerprint = JSON.stringify({
    branchId: body.branchId,
    items: [...body.items].sort((a, b) => a.productId - b.productId),
  });
  const result = await prisma.$transaction(async tx => {
    await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${body.requestId}, 0))`);
    const previous = await tx.auditLog.findFirst({
      where: { entity: "manual_stock_sale", entityId: body.requestId },
      select: { metadata: true },
    });
    if (previous) {
      const saved = z.object({
        requestFingerprint: z.string(),
        response: z.object({
          branchId: z.number(),
          branchName: z.string(),
          requestId: z.string(),
          items: z.array(z.object({
            productId: z.number(), productName: z.string(), quantity: z.number(),
            unitPrice: z.string(), totalAmount: z.string(), quantityLeft: z.number(),
          })),
          totalAmount: z.string(),
        }),
      }).safeParse(previous.metadata);
      if (!saved.success) throw new Error("Stored manual stock sale record is invalid.");
      if (saved.data.requestFingerprint !== requestFingerprint) {
        throw conflict("This request ID has already been used for different quantities.");
      }
      return { replayed: true, response: saved.data.response };
    }

    const itemsToSell = [...body.items].sort((a, b) => a.productId - b.productId);
    const branch = await tx.branch.findUnique({ where: { id: body.branchId } });
    if (!branch?.isActive) throw badRequest("Choose an active branch.");
    const products = await tx.product.findMany({
      where: { id: { in: itemsToSell.map(item => item.productId) }, isActive: true },
      select: { id: true, name: true, sellingPrice: true },
    });
    if (products.length !== itemsToSell.length) throw badRequest("One or more products are missing or inactive.");

    let totalAmount = new Prisma.Decimal(0);
    const items: {
      productId: number; productName: string; quantity: number; unitPrice: string; totalAmount: string; quantityLeft: number;
    }[] = [];
    for (const item of itemsToSell) {
      const product = products.find(candidate => candidate.id === item.productId);
      if (!product) throw badRequest("One or more products are missing or inactive.");
      const lineTotal = product.sellingPrice.mul(item.quantity);
      totalAmount = totalAmount.add(lineTotal);
      const stock = await applyStockChange(tx, {
        branchId: body.branchId, productId: item.productId, delta: -item.quantity, type: "SALE",
        userId, referenceType: "manual-stock-sale", referenceId: body.requestId,
      });
      items.push({
        productId: product.id, productName: product.name, quantity: item.quantity,
        unitPrice: product.sellingPrice.toFixed(2), totalAmount: lineTotal.toFixed(2), quantityLeft: stock.after,
      });
    }
    const response = {
      branchId: body.branchId, branchName: branch.name, requestId: body.requestId,
      items, totalAmount: totalAmount.toFixed(2),
    };
    await tx.auditLog.create({ data: {
      userId, action: "MANUAL_STOCK_SALE_RECORDED", entity: "manual_stock_sale", entityId: body.requestId,
      metadata: { requestFingerprint, response }, ip: req.ip,
    } });
    return { replayed: false, response };
  });

  res.status(result.replayed ? 200 : 201).json(result.response);
}));

// Add stock to ONE branch.
inventoryRouter.post("/add-stock", requireRole("MANAGER"), validateBody(addStockSchema), asyncHandler(async (req, res) => {
  const b = req.body as ReturnType<typeof addStockSchema.parse>;
  const [branch, product] = await Promise.all([
    prisma.branch.findUnique({ where: { id: b.branchId } }), prisma.product.findUnique({ where: { id: b.productId } }),
  ]);
  if (!branch || !branch.isActive) throw badRequest("Choose an active branch.");
  if (!product) throw notFound("Product");

  const result = await prisma.$transaction(async tx => {
    const earlier = await tx.stockMovement.count({ where: { branchId: b.branchId, productId: b.productId } });
    return applyStockChange(tx, {
      branchId: b.branchId, productId: b.productId, delta: b.quantity, userId: req.auth!.user.id,
      type: earlier === 0 ? "INITIAL_STOCK" : "OTHER",
    });
  });
  await audit({ userId: req.auth!.user.id, action: "STOCK_ADDED", entity: "product", entityId: b.productId,
    metadata: { branchId: b.branchId, quantity: b.quantity, before: result.before, after: result.after }, ip: req.ip });
  res.status(201).json({ before: result.before, after: result.after });
}));

// Stock-take style correction: the Manager enters the counted quantity.
inventoryRouter.post("/adjust", requireRole("MANAGER"), validateBody(adjustStockSchema), asyncHandler(async (req, res) => {
  const b = req.body as ReturnType<typeof adjustStockSchema.parse>;
  const result = await prisma.$transaction(async tx => {
    const row = await lockStock(tx, b.branchId, b.productId);
    if (!row) throw conflict("This branch has no stock record for that product. Add stock first.");
    const delta = b.newQuantity - row.quantity;
    if (delta === 0) throw badRequest("The counted quantity matches the current stock. Nothing to adjust.");
    return applyStockChange(tx, { branchId: b.branchId, productId: b.productId, delta, type: "ADJUSTMENT", userId: req.auth!.user.id });
  });
  await audit({ userId: req.auth!.user.id, action: "STOCK_ADJUSTED", entity: "product", entityId: b.productId,
    metadata: { branchId: b.branchId, before: result.before, after: result.after }, ip: req.ip });
  res.json({ before: result.before, after: result.after });
}));

inventoryRouter.post("/damaged", requireRole("MANAGER"), validateBody(damageStockSchema), asyncHandler(async (req, res) => {
  const b = req.body as ReturnType<typeof damageStockSchema.parse>;
  const result = await prisma.$transaction(async tx => {
    const row = await lockStock(tx, b.branchId, b.productId);
    if (!row) throw conflict("This branch has no stock record for that product. Add stock first.");
    const stock = await applyStockChange(tx, {
      branchId: b.branchId, productId: b.productId, delta: -b.quantity, type: "ADJUSTMENT",
      referenceType: "damage", userId: req.auth!.user.id,
    });
    await tx.branchInventory.update({ where: { id: row.id }, data: { damagedQty: { increment: b.quantity } } });
    return stock;
  });
  await audit({ userId: req.auth!.user.id, action: "STOCK_MARKED_DAMAGED", entity: "product", entityId: b.productId,
    metadata: { branchId: b.branchId, quantity: b.quantity, before: result.before, after: result.after }, ip: req.ip });
  res.json({ before: result.before, after: result.after });
}));

inventoryRouter.post("/distribute", requireRole("MANAGER"), validateBody(distributeStockSchema), asyncHandler(async (req, res) => {
  const body = req.body as ReturnType<typeof distributeStockSchema.parse>;
  const userId = req.auth!.user.id;
  const transfer = await prisma.$transaction(async tx => {
    const [fromBranch, toBranch, product] = await Promise.all([
      tx.branch.findUnique({ where: { id: body.fromBranchId } }),
      tx.branch.findUnique({ where: { id: body.toBranchId } }),
      tx.product.findUnique({ where: { id: body.productId } }),
    ]);
    if (!fromBranch?.isActive) throw badRequest("Choose an active sending branch.");
    if (!toBranch?.isActive) throw badRequest("Choose an active destination branch.");
    if (!product?.isActive) throw badRequest("Choose an active product.");

    const stock = await lockStock(tx, body.fromBranchId, body.productId);
    if (!stock) throw conflict("The sending branch has no stock record for this product.");
    const available = stock.quantity - stock.reservedQty;
    if (body.quantity > available) throw conflict(`Only ${Math.max(0, available)} unreserved unit(s) are available to distribute.`);

    const now = new Date();
    const created = await tx.stockTransfer.create({ data: {
      fromBranchId: body.fromBranchId, toBranchId: body.toBranchId, status: "RECEIVED",
      requestedById: userId, approvedById: userId, approvedAt: now, dispatchedById: userId, dispatchedAt: now,
      receivedById: userId, receivedAt: now,
      items: { create: {
        productId: body.productId, requestedQty: body.quantity, approvedQty: body.quantity,
        dispatchedQty: body.quantity, receivedQty: body.quantity, unitCost: product.costPrice,
      } },
    } });
    await reserveStock(tx, { branchId: body.fromBranchId, productId: body.productId, quantity: body.quantity });
    await dispatchReservedStock(tx, {
      branchId: body.fromBranchId, productId: body.productId, quantity: body.quantity, transferId: created.id, userId,
    });
    await applyStockChange(tx, {
      branchId: body.toBranchId, productId: body.productId, delta: body.quantity, type: "TRANSFER_RECEIVED",
      userId, referenceType: "transfer", referenceId: created.id,
    });
    return tx.stockTransfer.update({
      where: { id: created.id }, data: { reference: `TR-${String(created.id).padStart(6, "0")}` },
      select: { id: true, reference: true },
    });
  });
  await audit({ userId, action: "STOCK_DISTRIBUTED", entity: "transfer", entityId: transfer.id,
    metadata: { productId: body.productId, fromBranchId: body.fromBranchId, toBranchId: body.toBranchId, quantity: body.quantity }, ip: req.ip });
  res.status(201).json({ transfer, message: "Stock distributed and added to the destination branch." });
}));
