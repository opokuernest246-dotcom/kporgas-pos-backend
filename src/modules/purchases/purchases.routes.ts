import { Prisma } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/db.js";
import { requireRole } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { audit } from "../../utils/audit.js";
import { badRequest, conflict, notFound } from "../../utils/errors.js";
import { pageMeta, pageQuery } from "../../utils/pagination.js";
import { applyStockChange, dispatchReservedStock, reserveStock } from "../inventory/stock.service.js";
import { createPurchaseSchema, listPurchasesQuery, receivePurchaseSchema, updatePurchaseSchema } from "./purchases.schemas.js";

export const purchasesRouter = Router();
purchasesRouter.use(requireRole("MANAGER"));

const include = {
  branch: { select: { id: true, name: true } },
  items: { include: { product: { select: { id: true, name: true } } }, orderBy: { id: "asc" as const } },
} satisfies Prisma.PurchaseInclude;

type Full = Prisma.PurchaseGetPayload<{ include: typeof include }>;
const present = (p: Full) => ({
  id: p.id, status: p.status, invoiceRef: p.invoiceRef, notes: p.notes, createdAt: p.createdAt, receivedAt: p.receivedAt,
  purchaseDate: p.purchaseDate.toISOString().slice(0, 10), branch: p.branch,
  totalCost: p.items.reduce((s, i) => s.add(i.unitCost.mul(i.quantityOrdered)), new Prisma.Decimal(0)).toFixed(2),
  items: p.items.map(i => ({ id: i.id, productId: i.productId, productName: i.product.name, quantityOrdered: i.quantityOrdered,
    quantityReceived: i.quantityReceived, unitCost: i.unitCost.toFixed(2) })),
});

purchasesRouter.get("/", asyncHandler(async (req, res) => {
  const { page, pageSize } = pageQuery.parse(req.query);
  const where = listPurchasesQuery.parse(req.query);
  const [total, rows] = await Promise.all([
    prisma.purchase.count({ where }),
    prisma.purchase.findMany({ where, include, orderBy: { id: "desc" }, skip: (page - 1) * pageSize, take: pageSize }),
  ]);
  res.json({ purchases: rows.map(present), ...pageMeta(page, pageSize, total) });
}));

purchasesRouter.get("/new-arrivals", asyncHandler(async (_req, res) => {
  const rows = await prisma.$queryRaw<{
    purchaseId: number; purchaseItemId: number; purchaseDate: Date; invoiceRef: string | null;
    warehouseBranchId: number; warehouseBranchName: string; productId: number; productName: string;
    quantityReceived: number; allocatedQty: bigint | number;
  }[]>(Prisma.sql`
    SELECT p.id AS "purchaseId", pi.id AS "purchaseItemId", p."purchaseDate", p."invoiceRef",
           p."branchId" AS "warehouseBranchId", b.name AS "warehouseBranchName",
           pi."productId", pr.name AS "productName", pi."quantityReceived",
           COALESCE(SUM(
             CASE WHEN t.status = 'PENDING_APPROVAL' THEN ti."requestedQty" ELSE ti."approvedQty" END
           ) FILTER (WHERE t.status IS NOT NULL AND t.status NOT IN ('CANCELLED', 'REJECTED')), 0) AS "allocatedQty"
    FROM purchase_items pi
    JOIN purchases p ON p.id = pi."purchaseId"
    JOIN branches b ON b.id = p."branchId"
    JOIN products pr ON pr.id = pi."productId"
    LEFT JOIN stock_transfer_items ti ON ti."purchaseItemId" = pi.id
    LEFT JOIN stock_transfers t ON t.id = ti."transferId"
    WHERE pi."quantityReceived" > 0
    GROUP BY p.id, pi.id, b.name, pr.name
    HAVING pi."quantityReceived" > COALESCE(SUM(
      CASE WHEN t.status = 'PENDING_APPROVAL' THEN ti."requestedQty" ELSE ti."approvedQty" END
    ) FILTER (WHERE t.status IS NOT NULL AND t.status NOT IN ('CANCELLED', 'REJECTED')), 0)
    ORDER BY p."purchaseDate" DESC, p.id DESC, pr.name ASC`);
  res.json({ arrivals: rows.map(row => {
    const allocatedQty = Number(row.allocatedQty);
    return {
      ...row,
      purchaseDate: row.purchaseDate.toISOString().slice(0, 10),
      allocatedQty,
      remainingQty: Math.max(0, row.quantityReceived - allocatedQty),
    };
  }) });
}));

purchasesRouter.get("/:purchaseId", asyncHandler(async (req, res) => {
  const p = await prisma.purchase.findUnique({ where: { id: Number(req.params.purchaseId) }, include });
  if (!p) throw notFound("Purchase");
  res.json({ purchase: present(p) });
}));

purchasesRouter.put("/:purchaseId", validateBody(updatePurchaseSchema), asyncHandler(async (req, res) => {
  const purchaseId = Number(req.params.purchaseId);
  const body = req.body as ReturnType<typeof updatePurchaseSchema.parse>;
  const userId = req.auth!.user.id;
  const updated = await prisma.$transaction(async tx => {
    const locked = await tx.$queryRaw<{ status: string }[]>(Prisma.sql`
      SELECT status FROM purchases WHERE id = ${purchaseId} FOR UPDATE`);
    if (!locked[0]) throw notFound("Purchase");
    if (locked[0].status === "CANCELLED") throw conflict("Cancelled purchases cannot be edited.");
    const purchaseReceived = locked[0].status === "RECEIVED";

    await tx.$queryRaw(Prisma.sql`
      SELECT id FROM purchase_items WHERE "purchaseId" = ${purchaseId} ORDER BY id FOR UPDATE`);
    const current = await tx.purchase.findUniqueOrThrow({ where: { id: purchaseId }, include: { items: true } });
    const currentById = new Map(current.items.map(item => [item.id, item]));
    const requestedById = new Map(body.items.flatMap(item => item.itemId === undefined ? [] : [[item.itemId, item] as const]));
    for (const line of body.items) {
      if (line.itemId === undefined) continue;
      const existing = currentById.get(line.itemId);
      if (!existing) throw badRequest("A purchase line does not belong to this purchase.");
      if (existing.productId !== line.productId) throw badRequest("Existing purchase products cannot be changed; remove the line and add the correct product.");
    }

    const allocationRows = current.items.length
      ? await tx.$queryRaw<{ purchaseItemId: number; allocatedQty: bigint | number }[]>(Prisma.sql`
        SELECT ti."purchaseItemId",
               COALESCE(SUM(CASE WHEN t.status = 'PENDING_APPROVAL' THEN ti."requestedQty" ELSE ti."approvedQty" END), 0) AS "allocatedQty"
        FROM stock_transfer_items ti
        JOIN stock_transfers t ON t.id = ti."transferId"
        WHERE ti."purchaseItemId" IN (${Prisma.join(current.items.map(item => item.id))})
          AND t.status NOT IN ('CANCELLED', 'REJECTED')
        GROUP BY ti."purchaseItemId"`)
      : [];
    const allocatedByItem = new Map(allocationRows.map(row => [row.purchaseItemId, Number(row.allocatedQty)]));
    let stockChanged = false;

    for (const item of current.items) {
      const requested = requestedById.get(item.id);
      const quantityOrdered = requested?.quantity ?? 0;
      const lineReceived = item.quantityReceived >= item.quantityOrdered;
      const quantityReceived = !requested
        ? 0
        : quantityOrdered >= item.quantityOrdered
          ? item.quantityReceived + (lineReceived ? quantityOrdered - item.quantityOrdered : 0)
          : Math.min(item.quantityReceived, quantityOrdered);
      const allocated = allocatedByItem.get(item.id) ?? 0;
      if (allocated > quantityReceived) {
        throw conflict(`A purchase line has ${allocated} unit(s) already distributed and cannot be reduced below that amount.`);
      }

      const stockDelta = quantityReceived - item.quantityReceived;
      if (stockDelta !== 0) {
        await applyStockChange(tx, {
          branchId: current.branchId, productId: item.productId, delta: stockDelta, type: "PURCHASE_RECEIVED",
          userId, referenceType: "purchase", referenceId: purchaseId,
        });
        stockChanged = true;
      }

      if (!requested) {
        await tx.purchaseItem.delete({ where: { id: item.id } });
      } else {
        await tx.purchaseItem.update({
          where: { id: item.id },
          data: { quantityOrdered, quantityReceived },
        });
      }
    }

    const newLines = body.items.filter(item => item.itemId === undefined);
    if (newLines.length) {
      const products = await tx.product.findMany({
        where: { id: { in: newLines.map(item => item.productId) } },
        select: { id: true, sellingPrice: true },
      });
      if (products.length !== newLines.length) throw badRequest("One or more products are missing.");
      for (const line of newLines) {
        const product = products.find(item => item.id === line.productId)!;
        await tx.purchaseItem.create({
          data: {
            purchaseId, productId: product.id, quantityOrdered: line.quantity,
            quantityReceived: purchaseReceived ? line.quantity : 0, unitCost: product.sellingPrice,
          },
        });
        if (purchaseReceived) {
          await applyStockChange(tx, {
            branchId: current.branchId, productId: product.id, delta: line.quantity, type: "PURCHASE_RECEIVED",
            userId, referenceType: "purchase", referenceId: purchaseId,
          });
          stockChanged = true;
        }
      }
    }

    const items = await tx.purchaseItem.findMany({ where: { purchaseId } });
    const hasReceived = items.some(item => item.quantityReceived > 0);
    const complete = items.every(item => item.quantityReceived >= item.quantityOrdered);
    const status = complete ? "RECEIVED" : hasReceived ? "PARTIALLY_RECEIVED" : "ORDERED";
    return tx.purchase.update({
      where: { id: purchaseId },
      data: {
        invoiceRef: body.invoiceRef,
        purchaseDate: new Date(`${body.purchaseDate}T00:00:00.000Z`),
        status,
        ...(stockChanged && hasReceived ? { receivedById: userId, receivedAt: new Date() } : {}),
        ...(!hasReceived ? { receivedById: null, receivedAt: null } : {}),
      },
      include,
    });
  });
  await audit({
    userId, action: "PURCHASE_UPDATED", entity: "purchase", entityId: purchaseId,
    metadata: {
      invoiceRef: updated.invoiceRef, purchaseDate: body.purchaseDate,
      items: body.items.map(item => ({ itemId: item.itemId ?? null, productId: item.productId, quantity: item.quantity })),
    },
    ip: req.ip,
  });
  res.json({ purchase: present(updated) });
}));

const distributeArrivalSchema = z.object({
  purchaseItemId: z.number().int().positive(),
  toBranchId: z.number().int().positive(),
  quantity: z.number().int().min(1).max(1_000_000),
});

purchasesRouter.post("/:purchaseId/distribute", validateBody(distributeArrivalSchema), asyncHandler(async (req, res) => {
  const purchaseId = Number(req.params.purchaseId);
  const { purchaseItemId, toBranchId, quantity } = req.body as z.infer<typeof distributeArrivalSchema>;
  const userId = req.auth!.user.id;
  const transfer = await prisma.$transaction(async tx => {
    const locked = await tx.$queryRaw<{ id: number; purchaseId: number; productId: number; quantityReceived: number; branchId: number }[]>(Prisma.sql`
      SELECT pi.id, pi."purchaseId", pi."productId", pi."quantityReceived", p."branchId"
      FROM purchase_items pi JOIN purchases p ON p.id = pi."purchaseId"
      WHERE pi.id = ${purchaseItemId} AND pi."purchaseId" = ${purchaseId}
      FOR UPDATE OF pi`);
    const item = locked[0];
    if (!item) throw notFound("Purchased item");
    const branch = await tx.branch.findUnique({ where: { id: toBranchId } });
    if (!branch?.isActive) throw badRequest("Choose an active destination branch.");
    if (branch.id === item.branchId) throw badRequest("Choose a branch other than the arrivals warehouse.");

    const allocated = await tx.$queryRaw<{ quantity: bigint | number }[]>(Prisma.sql`
      SELECT COALESCE(SUM(
        CASE WHEN t.status = 'PENDING_APPROVAL' THEN ti."requestedQty" ELSE ti."approvedQty" END
      ), 0) AS quantity
      FROM stock_transfer_items ti
      JOIN stock_transfers t ON t.id = ti."transferId"
      WHERE ti."purchaseItemId" = ${purchaseItemId}
        AND t.status NOT IN ('CANCELLED', 'REJECTED')`);
    const remaining = Math.max(0, item.quantityReceived - Number(allocated[0]?.quantity ?? 0));
    if (quantity > remaining) {
      throw conflict(`Only ${remaining} unit(s) from this purchase are available to distribute. The quantity cannot exceed what was bought and received.`);
    }

    await reserveStock(tx, { branchId: item.branchId, productId: item.productId, quantity });
    const now = new Date();
    const created = await tx.stockTransfer.create({ data: {
      fromBranchId: item.branchId, toBranchId, status: "IN_TRANSIT", requestedById: userId,
      approvedById: userId, approvedAt: now, dispatchedById: userId, dispatchedAt: now,
      items: { create: {
        productId: item.productId, purchaseItemId, requestedQty: quantity, approvedQty: quantity, dispatchedQty: quantity,
      } },
    } });
    await dispatchReservedStock(tx, { branchId: item.branchId, productId: item.productId, quantity, transferId: created.id, userId });
    return tx.stockTransfer.update({
      where: { id: created.id }, data: { reference: `TR-${String(created.id).padStart(6, "0")}` },
      select: { id: true, reference: true },
    });
  });
  await audit({ userId, action: "PURCHASE_ARRIVAL_DISTRIBUTED", entity: "purchase", entityId: purchaseId,
    metadata: { purchaseItemId, toBranchId, quantity, transferId: transfer.id }, ip: req.ip });
  res.status(201).json({ transfer, message: "Arrival dispatched to the destination branch." });
}));

// Add-stock purchases are recorded as received and update stock in one transaction.
purchasesRouter.post("/", validateBody(createPurchaseSchema), asyncHandler(async (req, res) => {
  const b = req.body as ReturnType<typeof createPurchaseSchema.parse>;
  const [requestedBranch, products] = await Promise.all([
    prisma.branch.findFirst({ where: { isActive: true }, orderBy: { id: "asc" } }),
    prisma.product.findMany({ where: { id: { in: b.items.map(i => i.productId) } }, select: { id: true, sellingPrice: true } }),
  ]);
  if (requestedBranch && !requestedBranch.isActive) throw badRequest("Choose an active receiving branch.");
  if (products.length !== b.items.length) throw badRequest("One or more products are missing.");
  for (const item of b.items) {
    const product = products.find(p => p.id === item.productId);
    if (!product || new Prisma.Decimal(item.unitCost).cmp(product.sellingPrice) !== 0) {
      throw badRequest("Purchase prices must match the registered selling price.");
    }
  }

  const branch = requestedBranch;
  if (!branch) throw badRequest("Create at least one active branch before adding stock.");

  const legacyColumn = await prisma.$queryRaw<{ exists: boolean }[]>(Prisma.sql`
    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'purchases' AND column_name = 'supplierId'
    ) AS exists`);
  const purchase = await prisma.$transaction(async tx => {
    let purchaseId: number;
    if (legacyColumn[0]?.exists) {
      let supplierRows = await tx.$queryRaw<{ id: number }[]>(Prisma.sql`
        SELECT id FROM suppliers WHERE name = 'Company stock' LIMIT 1`);
      let supplierId = supplierRows[0]?.id;
      if (!supplierId) {
        const created = await tx.$queryRaw<{ id: number }[]>(Prisma.sql`
          INSERT INTO suppliers ("name", "isActive", "createdAt", "updatedAt")
          VALUES ('Company stock', TRUE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
          RETURNING id`);
        supplierId = created[0]?.id;
      }
      if (!supplierId) throw badRequest("Unable to initialize company stock.");

      const created = await tx.$queryRaw<{ id: number }[]>(Prisma.sql`
        INSERT INTO purchases ("supplierId", "branchId", "invoiceRef", "purchaseDate", "status", "notes", "createdById", "receivedById", "receivedAt", "createdAt", "updatedAt")
        VALUES (${supplierId}, ${branch.id}, ${b.invoiceRef ?? null}, ${new Date(`${b.purchaseDate}T00:00:00.000Z`)}, 'RECEIVED', ${b.notes ?? null}, ${req.auth!.user.id}, ${req.auth!.user.id}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
        RETURNING id`);
      purchaseId = created[0]?.id ?? 0;
      if (!purchaseId) throw badRequest("Unable to create the purchase.");
      await tx.purchaseItem.createMany({
        data: b.items.map(i => ({ purchaseId, productId: i.productId, quantityOrdered: i.quantity, quantityReceived: i.quantity, unitCost: i.unitCost })),
      });
    } else {
      const created = await tx.purchase.create({
        data: {
          branchId: branch.id, invoiceRef: b.invoiceRef ?? null, notes: b.notes ?? null,
          purchaseDate: new Date(`${b.purchaseDate}T00:00:00.000Z`), createdById: req.auth!.user.id,
          receivedById: req.auth!.user.id, receivedAt: new Date(), status: "RECEIVED",
          items: { create: b.items.map(i => ({
            productId: i.productId, quantityOrdered: i.quantity, quantityReceived: i.quantity, unitCost: i.unitCost,
          })) },
        },
        select: { id: true },
      });
      purchaseId = created.id;
    }

    for (const item of b.items) {
      await applyStockChange(tx, {
        branchId: branch.id, productId: item.productId, delta: item.quantity, type: "PURCHASE_RECEIVED",
        userId: req.auth!.user.id, referenceType: "purchase", referenceId: purchaseId,
      });
    }

    await tx.auditLog.create({ data: {
      userId: req.auth!.user.id, action: "PURCHASE_CREATED", entity: "purchase", entityId: String(purchaseId),
      metadata: { branchId: branch.id, invoiceRef: b.invoiceRef ?? null }, ip: req.ip,
    } });
    return tx.purchase.findUniqueOrThrow({ where: { id: purchaseId }, include });
  }, { maxWait: 10_000, timeout: 30_000 });
  res.status(201).json({ purchase: present(purchase) });
}));

// Confirm goods received (full or partial). The purchase row is locked so double submits cannot over-receive.
purchasesRouter.post("/:purchaseId/receive", validateBody(receivePurchaseSchema), asyncHandler(async (req, res) => {
  const id = Number(req.params.purchaseId);
  const userId = req.auth!.user.id;
  const body = req.body as ReturnType<typeof receivePurchaseSchema.parse>;

  const purchase = await prisma.$transaction(async tx => {
    const locked = await tx.$queryRaw<{ status: string }[]>(Prisma.sql`SELECT status FROM purchases WHERE id = ${id} FOR UPDATE`);
    if (!locked[0]) throw notFound("Purchase");
    if (locked[0].status !== "ORDERED" && locked[0].status !== "PARTIALLY_RECEIVED") throw conflict("This purchase is not open for receiving.");

    const current = await tx.purchase.findUniqueOrThrow({ where: { id }, include: { items: true } });
    for (const line of body.items) {
      if (line.quantity === 0) continue;
      const item = current.items.find(i => i.id === line.itemId);
      if (!item) throw badRequest("A line does not belong to this purchase.");
      const remaining = item.quantityOrdered - item.quantityReceived;
      if (line.quantity > remaining) throw conflict(`Only ${remaining} unit(s) are still expected for one of the lines.`);
      await applyStockChange(tx, {
        branchId: current.branchId, productId: item.productId, delta: line.quantity, type: "PURCHASE_RECEIVED", userId,
        referenceType: "purchase", referenceId: id,
      });
      await tx.purchaseItem.update({ where: { id: item.id }, data: { quantityReceived: { increment: line.quantity } } });
    }
    const items = await tx.purchaseItem.findMany({ where: { purchaseId: id } });
    const complete = items.every(i => i.quantityReceived >= i.quantityOrdered);
    return tx.purchase.update({
      where: { id },
      data: { status: complete ? "RECEIVED" : "PARTIALLY_RECEIVED", receivedById: userId, receivedAt: new Date() },
      include,
    });
  });
  await audit({ userId, action: "PURCHASE_RECEIVED", entity: "purchase", entityId: id,
    metadata: { lines: body.items.filter(i => i.quantity > 0), status: purchase.status }, ip: req.ip });
  res.json({ purchase: present(purchase) });
}));

// Only a purchase with nothing received can be cancelled.
purchasesRouter.post("/:purchaseId/cancel", asyncHandler(async (req, res) => {
  const id = Number(req.params.purchaseId);
  const purchase = await prisma.$transaction(async tx => {
    const locked = await tx.$queryRaw<{ status: string }[]>(Prisma.sql`SELECT status FROM purchases WHERE id = ${id} FOR UPDATE`);
    if (!locked[0]) throw notFound("Purchase");
    if (locked[0].status !== "ORDERED") throw conflict("Only purchases with no goods received can be cancelled.");
    return tx.purchase.update({ where: { id }, data: { status: "CANCELLED" }, include });
  });
  await audit({ userId: req.auth!.user.id, action: "PURCHASE_CANCELLED", entity: "purchase", entityId: id, ip: req.ip });
  res.json({ purchase: present(purchase) });
}));
