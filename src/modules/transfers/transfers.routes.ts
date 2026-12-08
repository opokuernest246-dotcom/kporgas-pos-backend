import { Prisma, type TransferStatus } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/db.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { audit } from "../../utils/audit.js";
import { AppError, badRequest, conflict, forbidden, notFound } from "../../utils/errors.js";
import { pageMeta, pageQuery } from "../../utils/pagination.js";
import { applyStockChange, dispatchReservedStock, releaseReservation, reserveStock } from "../inventory/stock.service.js";
import { inTransitTotals } from "./transit.js";

export const transfersRouter = Router();
transfersRouter.use(requireAuth);

const OPEN: TransferStatus[] = ["PENDING_APPROVAL", "APPROVED", "IN_TRANSIT", "PARTIALLY_RECEIVED"];
const include = {
  fromBranch: { select: { id: true, name: true, code: true } },
  toBranch: { select: { id: true, name: true, code: true } },
  items: { include: { product: { select: { id: true, name: true } } }, orderBy: { id: "asc" as const } },
} satisfies Prisma.StockTransferInclude;
type Full = Prisma.StockTransferGetPayload<{ include: typeof include }>;
const outstanding = (i: { dispatchedQty: number; receivedQty: number; writtenOffQty: number }) => i.dispatchedQty - i.receivedQty - i.writtenOffQty;

async function present(rows: Full[]) {
  const ids = [...new Set(rows.flatMap(t => [t.requestedById, t.approvedById, t.dispatchedById, t.receivedById]).filter((x): x is number => !!x))];
  const names = new Map((await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map(u => [u.id, u.name]));
  const n = (id: number | null) => (id ? names.get(id) ?? null : null);
  return rows.map(t => ({
    id: t.id, reference: t.reference, status: t.status, reason: t.reason, fromBranch: t.fromBranch, toBranch: t.toBranch,
    requestedBy: n(t.requestedById), approvedBy: n(t.approvedById), dispatchedBy: n(t.dispatchedById), receivedBy: n(t.receivedById),
    requestedAt: t.requestedAt, approvedAt: t.approvedAt, dispatchedAt: t.dispatchedAt, receivedAt: t.receivedAt,
    rejectionReason: t.rejectionReason, discrepancyNotes: t.discrepancyNotes,
    items: t.items.map(i => ({ id: i.id, productId: i.productId, productName: i.product.name, requestedQty: i.requestedQty, approvedQty: i.approvedQty,
      dispatchedQty: i.dispatchedQty, receivedQty: i.receivedQty, writtenOffQty: i.writtenOffQty, outstandingQty: outstanding(i) })),
  }));
}

async function lockTransfer(tx: Prisma.TransactionClient, id: number): Promise<TransferStatus> {
  const r = await tx.$queryRaw<{ status: TransferStatus }[]>(Prisma.sql`SELECT status FROM stock_transfers WHERE id = ${id} FOR UPDATE`);
  if (!r[0]) throw notFound("Transfer");
  return r[0].status;
}

const settledStatus = (items: { dispatchedQty: number; receivedQty: number; writtenOffQty: number }[]): TransferStatus => {
  if (items.every(i => outstanding(i) <= 0)) return items.some(i => i.writtenOffQty > 0) ? "DISCREPANCY_REPORTED" : "RECEIVED";
  return items.some(i => i.receivedQty > 0) ? "PARTIALLY_RECEIVED" : "IN_TRANSIT";
};
const note = (existing: string | null, who: string, text?: string) => (text ? `${existing ? existing + "\n" : ""}[${new Date().toISOString().slice(0, 16)} ${who}] ${text}` : existing);

const uniq = <T,>(a: T[], k: (x: T) => unknown) => new Set(a.map(k)).size === a.length;
const createSchema = z.object({
  fromBranchId: z.number().int().positive(), toBranchId: z.number().int().positive(), reason: z.string().trim().min(3).max(255),
  items: z.array(z.object({ productId: z.number().int().positive(), quantity: z.number().int().min(1).max(1_000_000) })).min(1).max(100),
}).refine(v => v.fromBranchId !== v.toBranchId, { message: "A branch cannot transfer stock to itself.", path: ["toBranchId"] })
  .refine(v => uniq(v.items, i => i.productId), "Each product can appear only once.");
const approveSchema = z.object({ items: z.array(z.object({ itemId: z.number().int().positive(), approvedQty: z.number().int().min(0) })).optional() });
const reasonSchema = z.object({ reason: z.string().trim().min(3).max(255) });
const receiveSchema = z.object({
  items: z.array(z.object({ itemId: z.number().int().positive(), quantity: z.number().int().min(0).max(1_000_000) })).min(1),
  notes: z.string().trim().max(500).optional(),
}).refine(v => uniq(v.items, i => i.itemId), "Each line can appear only once.").refine(v => v.items.some(i => i.quantity > 0), "Enter a received quantity for at least one line.");
const discrepancySchema = z.object({
  items: z.array(z.object({ itemId: z.number().int().positive(), quantity: z.number().int().min(1).max(1_000_000) })).min(1),
  notes: z.string().trim().min(3).max(500),
}).refine(v => uniq(v.items, i => i.itemId), "Each line can appear only once.");

const listQuery = z.object({
  status: z.enum(["PENDING_APPROVAL", "APPROVED", "REJECTED", "IN_TRANSIT", "PARTIALLY_RECEIVED", "RECEIVED", "CANCELLED", "DISCREPANCY_REPORTED"]).optional(),
  fromBranchId: z.coerce.number().int().positive().optional(), toBranchId: z.coerce.number().int().positive().optional(),
  open: z.enum(["true", "false"]).optional(),
});

// Manager: every transfer. Seller: only transfers coming TO their own branch (so they can confirm what arrived).
transfersRouter.get("/", asyncHandler(async (req, res) => {
  const user = req.auth!.user;
  const { page, pageSize } = pageQuery.parse(req.query);
  const q = listQuery.parse(req.query);
  const where: Prisma.StockTransferWhereInput = {
    ...(q.status && { status: q.status }), ...(q.open === "true" && { status: { in: OPEN } }),
    ...(user.role === "MANAGER" ? { ...(q.fromBranchId && { fromBranchId: q.fromBranchId }), ...(q.toBranchId && { toBranchId: q.toBranchId }) } : { toBranchId: user.branchId ?? -1 }),
  };
  const [total, rows] = await Promise.all([
    prisma.stockTransfer.count({ where }),
    prisma.stockTransfer.findMany({ where, include, orderBy: { id: "desc" }, skip: (page - 1) * pageSize, take: pageSize }),
  ]);
  res.json({ transfers: await present(rows), ...pageMeta(page, pageSize, total) });
}));

transfersRouter.get("/summary", requireRole("MANAGER"), asyncHandler(async (_req, res) => {
  const [grouped, transit, written] = await Promise.all([
    prisma.stockTransfer.groupBy({ by: ["status"], _count: true }),
    inTransitTotals(),
    prisma.stockTransferItem.aggregate({ _sum: { writtenOffQty: true } }),
  ]);
  const c = (s: TransferStatus) => grouped.find(g => g.status === s)?._count ?? 0;
  res.json({ pendingApproval: c("PENDING_APPROVAL"), approved: c("APPROVED"), inTransit: c("IN_TRANSIT") + c("PARTIALLY_RECEIVED"),
    outstanding: OPEN.reduce((n, s) => n + c(s), 0), discrepancies: c("DISCREPANCY_REPORTED"), writtenOffUnits: written._sum.writtenOffQty ?? 0,
    stockInTransitUnits: transit.units, stockInTransitValue: transit.value });
}));

transfersRouter.get("/:transferId", asyncHandler(async (req, res) => {
  const user = req.auth!.user;
  const t = await prisma.stockTransfer.findUnique({ where: { id: Number(req.params.transferId) }, include });
  if (!t || (user.role !== "MANAGER" && t.toBranchId !== user.branchId)) throw notFound("Transfer");
  res.json({ transfer: (await present([t]))[0] });
}));

// Step 1: request. Checks availability but changes NO stock.
transfersRouter.post("/", requireRole("MANAGER"), validateBody(createSchema), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof createSchema>;
  const [from, to] = await Promise.all([prisma.branch.findUnique({ where: { id: b.fromBranchId } }), prisma.branch.findUnique({ where: { id: b.toBranchId } })]);
  if (!from?.isActive || !to?.isActive) throw badRequest("Choose two active branches.");
  const products = await prisma.product.findMany({ where: { id: { in: b.items.map(i => i.productId) } }, select: { id: true, name: true } });
  if (products.length !== b.items.length) throw badRequest("One or more products do not exist.");
  const stock = await prisma.branchInventory.findMany({ where: { branchId: b.fromBranchId, productId: { in: b.items.map(i => i.productId) } } });
  for (const i of b.items) {
    const avail = (() => { const r = stock.find(s => s.productId === i.productId); return r ? r.quantity - r.reservedQty : 0; })();
    if (avail < i.quantity) throw conflict(`${from.name} has only ${Math.max(0, avail)} available of ${products.find(p => p.id === i.productId)!.name}.`);
  }
  const t = await prisma.$transaction(async tx => {
    const created = await tx.stockTransfer.create({ data: {
      fromBranchId: b.fromBranchId, toBranchId: b.toBranchId, reason: b.reason, requestedById: req.auth!.user.id,
      items: { create: b.items.map(i => ({ productId: i.productId, requestedQty: i.quantity })) },
    }});
    return tx.stockTransfer.update({ where: { id: created.id }, data: { reference: `TR-${String(created.id).padStart(6, "0")}` }, include });
  });
  await audit({ userId: req.auth!.user.id, action: "TRANSFER_REQUESTED", entity: "transfer", entityId: t.id, metadata: { reference: t.reference, from: b.fromBranchId, to: b.toBranchId, items: b.items }, ip: req.ip });
  res.status(201).json({ transfer: (await present([t]))[0] });
}));

// Step 2: approve. Approval RESERVES stock at the sender (it is not deducted yet).
transfersRouter.post("/:transferId/approve", requireRole("MANAGER"), validateBody(approveSchema), asyncHandler(async (req, res) => {
  const id = Number(req.params.transferId);
  const body = req.body as z.infer<typeof approveSchema>;
  const t = await prisma.$transaction(async tx => {
    if ((await lockTransfer(tx, id)) !== "PENDING_APPROVAL") throw conflict("This transfer is not waiting for approval.");
    const cur = await tx.stockTransfer.findUniqueOrThrow({ where: { id }, include: { items: true } });
    const qtyFor = (item: { id: number; requestedQty: number }) => {
      const o = body.items?.find(x => x.itemId === item.id);
      if (o && o.approvedQty > item.requestedQty) throw badRequest("The approved quantity cannot exceed the requested quantity.");
      return o ? o.approvedQty : item.requestedQty;
    };
    const lines = cur.items.map(i => ({ item: i, qty: qtyFor(i) }));
    if (body.items?.some(o => !cur.items.some(i => i.id === o.itemId))) throw badRequest("A line does not belong to this transfer.");
    if (lines.every(l => l.qty === 0)) throw badRequest("Approve at least one unit, or reject the transfer.");
    for (const l of [...lines].sort((a, b) => a.item.productId - b.item.productId)) {
      if (l.qty > 0) await reserveStock(tx, { branchId: cur.fromBranchId, productId: l.item.productId, quantity: l.qty });
      await tx.stockTransferItem.update({ where: { id: l.item.id }, data: { approvedQty: l.qty } });
    }
    return tx.stockTransfer.update({ where: { id }, data: { status: "APPROVED", approvedById: req.auth!.user.id, approvedAt: new Date() }, include });
  });
  await audit({ userId: req.auth!.user.id, action: "TRANSFER_APPROVED", entity: "transfer", entityId: id, metadata: { reference: t.reference }, ip: req.ip });
  res.json({ transfer: (await present([t]))[0] });
}));

transfersRouter.post("/:transferId/reject", requireRole("MANAGER"), validateBody(reasonSchema), asyncHandler(async (req, res) => {
  const id = Number(req.params.transferId);
  const t = await prisma.$transaction(async tx => {
    if ((await lockTransfer(tx, id)) !== "PENDING_APPROVAL") throw conflict("Only transfers waiting for approval can be rejected.");
    return tx.stockTransfer.update({ where: { id }, data: { status: "REJECTED", rejectionReason: req.body.reason }, include });
  });
  await audit({ userId: req.auth!.user.id, action: "TRANSFER_REJECTED", entity: "transfer", entityId: id, metadata: { reason: req.body.reason }, ip: req.ip });
  res.json({ transfer: (await present([t]))[0] });
}));

// Cancel before dispatch. If it was approved, the reserved stock is released.
transfersRouter.post("/:transferId/cancel", requireRole("MANAGER"), validateBody(reasonSchema), asyncHandler(async (req, res) => {
  const id = Number(req.params.transferId);
  const t = await prisma.$transaction(async tx => {
    const st = await lockTransfer(tx, id);
    if (st !== "PENDING_APPROVAL" && st !== "APPROVED") throw conflict("Only transfers that have not been dispatched can be cancelled.");
    const cur = await tx.stockTransfer.findUniqueOrThrow({ where: { id }, include: { items: true } });
    if (st === "APPROVED") {
      for (const i of [...cur.items].sort((a, b) => a.productId - b.productId)) {
        if (i.approvedQty > 0) await releaseReservation(tx, { branchId: cur.fromBranchId, productId: i.productId, quantity: i.approvedQty });
      }
    }
    return tx.stockTransfer.update({ where: { id }, data: { status: "CANCELLED", rejectionReason: req.body.reason }, include });
  });
  await audit({ userId: req.auth!.user.id, action: "TRANSFER_CANCELLED", entity: "transfer", entityId: id, metadata: { reason: req.body.reason }, ip: req.ip });
  res.json({ transfer: (await present([t]))[0] });
}));

// Step 3: dispatch. Reserved units leave the sender; the goods are now in transit.
transfersRouter.post("/:transferId/dispatch", requireRole("MANAGER"), asyncHandler(async (req, res) => {
  const id = Number(req.params.transferId);
  const t = await prisma.$transaction(async tx => {
    if ((await lockTransfer(tx, id)) !== "APPROVED") throw conflict("Only approved transfers can be dispatched (and only once).");
    const cur = await tx.stockTransfer.findUniqueOrThrow({ where: { id }, include: { items: { include: { product: true } } } });
    for (const i of [...cur.items].sort((a, b) => a.productId - b.productId)) {
      if (i.approvedQty === 0) continue;
      await dispatchReservedStock(tx, { branchId: cur.fromBranchId, productId: i.productId, quantity: i.approvedQty, transferId: id, userId: req.auth!.user.id, reason: `Transfer ${cur.reference} dispatched` });
      await tx.stockTransferItem.update({ where: { id: i.id }, data: { dispatchedQty: i.approvedQty, unitCost: i.product.costPrice } });
    }
    return tx.stockTransfer.update({ where: { id }, data: { status: "IN_TRANSIT", dispatchedById: req.auth!.user.id, dispatchedAt: new Date() }, include });
  });
  await audit({ userId: req.auth!.user.id, action: "TRANSFER_DISPATCHED", entity: "transfer", entityId: id, metadata: { reference: t.reference }, ip: req.ip });
  res.json({ transfer: (await present([t]))[0] });
}));

// Step 4: the receiving branch confirms what ACTUALLY arrived (Manager, or a Seller assigned to the receiving branch).
transfersRouter.post("/:transferId/receive", validateBody(receiveSchema), asyncHandler(async (req, res) => {
  const user = req.auth!.user;
  const id = Number(req.params.transferId);
  const body = req.body as z.infer<typeof receiveSchema>;
  const head = await prisma.stockTransfer.findUnique({ where: { id } });
  if (!head || (user.role !== "MANAGER" && head.toBranchId !== user.branchId)) throw notFound("Transfer");

  const t = await prisma.$transaction(async tx => {
    const st = await lockTransfer(tx, id);
    if (st !== "IN_TRANSIT" && st !== "PARTIALLY_RECEIVED") throw conflict("This transfer is not waiting to be received.");
    const cur = await tx.stockTransfer.findUniqueOrThrow({ where: { id }, include: { items: true } });
    const lines = body.items.filter(l => l.quantity > 0).map(l => {
      const item = cur.items.find(i => i.id === l.itemId);
      if (!item) throw badRequest("A line does not belong to this transfer.");
      return { item, qty: l.quantity };
    }).sort((a, b) => a.item.productId - b.item.productId);
    for (const { item, qty } of lines) {
      const left = outstanding(item);
      if (qty > left) throw conflict(`Only ${left} unit(s) are still expected for one of the lines.`);
      await applyStockChange(tx, { branchId: cur.toBranchId, productId: item.productId, delta: qty, type: "TRANSFER_RECEIVED", userId: user.id,
        referenceType: "transfer", referenceId: id, reason: `Transfer ${cur.reference} received` });
      await tx.stockTransferItem.update({ where: { id: item.id }, data: { receivedQty: { increment: qty } } });
    }
    const items = await tx.stockTransferItem.findMany({ where: { transferId: id } });
    return tx.stockTransfer.update({ where: { id }, data: { status: settledStatus(items), receivedById: user.id, receivedAt: new Date(),
      discrepancyNotes: note(cur.discrepancyNotes, user.name, body.notes) }, include });
  });
  await audit({ userId: user.id, action: "TRANSFER_RECEIVED", entity: "transfer", entityId: id, metadata: { reference: t.reference, status: t.status, lines: body.items.filter(l => l.quantity > 0) }, ip: req.ip });
  res.json({ transfer: (await present([t]))[0] });
}));

// Record units that will never arrive. They are written off as a visible discrepancy and no stock is added anywhere.
transfersRouter.post("/:transferId/discrepancy", requireRole("MANAGER"), validateBody(discrepancySchema), asyncHandler(async (req, res) => {
  const user = req.auth!.user;
  const id = Number(req.params.transferId);
  const body = req.body as z.infer<typeof discrepancySchema>;
  const t = await prisma.$transaction(async tx => {
    const st = await lockTransfer(tx, id);
    if (st !== "IN_TRANSIT" && st !== "PARTIALLY_RECEIVED") throw conflict("Discrepancies can only be reported for goods in transit.");
    const cur = await tx.stockTransfer.findUniqueOrThrow({ where: { id }, include: { items: true } });
    for (const l of body.items) {
      const item = cur.items.find(i => i.id === l.itemId);
      if (!item) throw badRequest("A line does not belong to this transfer.");
      const left = outstanding(item);
      if (l.quantity > left) throw conflict(`Only ${left} unit(s) are outstanding for one of the lines.`);
      await tx.stockTransferItem.update({ where: { id: item.id }, data: { writtenOffQty: { increment: l.quantity } } });
    }
    const items = await tx.stockTransferItem.findMany({ where: { transferId: id } });
    return tx.stockTransfer.update({ where: { id }, data: { status: settledStatus(items), discrepancyNotes: note(cur.discrepancyNotes, user.name, body.notes) }, include });
  });
  await audit({ userId: user.id, action: "TRANSFER_DISCREPANCY", entity: "transfer", entityId: id, metadata: { reference: t.reference, lines: body.items, notes: body.notes }, ip: req.ip });
  res.json({ transfer: (await present([t]))[0] });
}));

void AppError; void forbidden;
