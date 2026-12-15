import { Prisma } from "@prisma/client";
import { Router } from "express";
import { prisma } from "../../config/db.js";
import { requireRole } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { audit } from "../../utils/audit.js";
import { badRequest, conflict, notFound } from "../../utils/errors.js";
import { pageMeta, pageQuery } from "../../utils/pagination.js";
import { applyStockChange } from "../inventory/stock.service.js";
import { createPurchaseSchema, listPurchasesQuery, receivePurchaseSchema } from "./purchases.schemas.js";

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

purchasesRouter.get("/:purchaseId", asyncHandler(async (req, res) => {
  const p = await prisma.purchase.findUnique({ where: { id: Number(req.params.purchaseId) }, include });
  if (!p) throw notFound("Purchase");
  res.json({ purchase: present(p) });
}));

// Recording a purchase does NOT change stock. Stock changes only when goods are confirmed received.
purchasesRouter.post("/", validateBody(createPurchaseSchema), asyncHandler(async (req, res) => {
  const b = req.body as ReturnType<typeof createPurchaseSchema.parse>;
  const [requestedBranch, products] = await Promise.all([
    prisma.branch.findFirst({ where: { isActive: true }, orderBy: { id: "asc" } }),
    prisma.product.findMany({ where: { id: { in: b.items.map(i => i.productId) }, isActive: true }, select: { id: true, costPrice: true } }),
  ]);
  if (requestedBranch && !requestedBranch.isActive) throw badRequest("Choose an active receiving branch.");
  if (products.length !== b.items.length) throw badRequest("One or more products are missing or inactive.");
  for (const item of b.items) {
    const product = products.find(p => p.id === item.productId);
    if (!product || new Prisma.Decimal(item.unitCost).cmp(product.costPrice) !== 0) {
      throw badRequest("Purchase prices must match the fixed registered cost price.");
    }
  }

  const branch = requestedBranch;
  if (!branch) throw badRequest("Create at least one active branch before adding stock.");

  const legacyColumn = await prisma.$queryRaw<{ exists: boolean }[]>(Prisma.sql`
    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'purchases' AND column_name = 'supplierId'
    ) AS exists`);
  let purchase: Full;
  if (legacyColumn[0]?.exists) {
    purchase = await prisma.$transaction(async tx => {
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
        INSERT INTO purchases ("supplierId", "branchId", "invoiceRef", "purchaseDate", "status", "notes", "createdById", "createdAt", "updatedAt")
        VALUES (${supplierId}, ${branch.id}, ${b.invoiceRef ?? null}, ${new Date(`${b.purchaseDate}T00:00:00.000Z`)}, 'ORDERED', ${b.notes ?? null}, ${req.auth!.user.id}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
        RETURNING id`);
      const purchaseId = created[0]?.id;
      if (!purchaseId) throw badRequest("Unable to create the purchase.");
      await tx.purchaseItem.createMany({
        data: b.items.map(i => ({ purchaseId, productId: i.productId, quantityOrdered: i.quantity, quantityReceived: 0, unitCost: i.unitCost })),
      });
      return tx.purchase.findUniqueOrThrow({ where: { id: purchaseId }, include });
    });
  } else {
    purchase = await prisma.purchase.create({
      data: {
        branchId: branch.id, invoiceRef: b.invoiceRef ?? null, notes: b.notes ?? null,
        purchaseDate: new Date(`${b.purchaseDate}T00:00:00.000Z`), createdById: req.auth!.user.id,
        items: { create: b.items.map(i => ({ productId: i.productId, quantityOrdered: i.quantity, unitCost: i.unitCost })) },
      },
      include,
    });
  }
  await audit({ userId: req.auth!.user.id, action: "PURCHASE_CREATED", entity: "purchase", entityId: purchase.id,
    metadata: { branchId: branch.id, invoiceRef: purchase.invoiceRef }, ip: req.ip });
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
