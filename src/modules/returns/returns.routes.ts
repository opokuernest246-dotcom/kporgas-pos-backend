import { Prisma } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/db.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { audit } from "../../utils/audit.js";
import { badRequest, conflict, forbidden, notFound } from "../../utils/errors.js";
import { pageMeta, pageQuery } from "../../utils/pagination.js";
import { applyStockChange } from "../inventory/stock.service.js";

export const returnsRouter = Router();
returnsRouter.use(requireAuth);

const D = Prisma.Decimal;
const r2 = (x: Prisma.Decimal) => x.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
const include = {
  sale: { select: { id: true, saleNumber: true, total: true } }, branch: { select: { id: true, name: true } },
  items: { include: { product: { select: { name: true } } }, orderBy: { id: "asc" as const } }, refund: true,
} satisfies Prisma.SaleReturnInclude;
type Full = Prisma.SaleReturnGetPayload<{ include: typeof include }>;

async function present(rows: Full[]) {
  const ids = [...new Set(rows.flatMap(r => [r.requestedById, r.decidedById]).filter((x): x is number => !!x))];
  const names = new Map((await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map(u => [u.id, u.name]));
  return rows.map(r => ({
    id: r.id, saleId: r.saleId, saleNumber: r.sale.saleNumber, saleTotal: r.sale.total.toFixed(2), branch: r.branch, status: r.status, reason: r.reason,
    requestedBy: names.get(r.requestedById) ?? null, decidedBy: r.decidedById ? names.get(r.decidedById) ?? null : null, decisionNote: r.decisionNote,
    requestedAt: r.requestedAt, decidedAt: r.decidedAt,
    items: r.items.map(i => ({ id: i.id, saleItemId: i.saleItemId, productName: i.product.name, quantity: i.quantity, condition: i.condition, unitPrice: i.unitPrice.toFixed(2), lineRefund: i.lineRefund?.toFixed(2) ?? null })),
    refund: r.refund ? { amount: r.refund.amount.toFixed(2), taxAmount: r.refund.taxAmount.toFixed(2), method: r.refund.method, reference: r.refund.reference, processedAt: r.refund.processedAt } : null,
  }));
}

const createSchema = z.object({
  saleId: z.number().int().positive(), reason: z.string().trim().min(3).max(255),
  items: z.array(z.object({ saleItemId: z.number().int().positive(), quantity: z.number().int().min(1).max(10_000), condition: z.enum(["SELLABLE", "DAMAGED"]).default("SELLABLE") })).min(1)
    .refine(v => new Set(v.map(i => i.saleItemId)).size === v.length, "Each item can appear only once."),
});
const approveSchema = z.object({
  refundMethod: z.enum(["CASH", "MOBILE_MONEY", "CARD", "OTHER"]), reference: z.string().trim().max(80).optional(), notes: z.string().trim().max(255).optional(),
  items: z.array(z.object({ returnItemId: z.number().int().positive(), condition: z.enum(["SELLABLE", "DAMAGED"]) })).optional(),
});

// Seller: returns of their own sales. Manager: all.
returnsRouter.get("/", asyncHandler(async (req, res) => {
  const user = req.auth!.user;
  const { page, pageSize } = pageQuery.parse(req.query);
  const q = z.object({ status: z.enum(["REQUESTED", "APPROVED", "REJECTED"]).optional(), branchId: z.coerce.number().int().positive().optional() }).parse(req.query);
  const where: Prisma.SaleReturnWhereInput = { ...(q.status && { status: q.status }),
    ...(user.role === "MANAGER" ? { ...(q.branchId && { branchId: q.branchId }) } : { sale: { sellerId: user.id } }) };
  const [total, rows] = await Promise.all([
    prisma.saleReturn.count({ where }),
    prisma.saleReturn.findMany({ where, include, orderBy: { id: "desc" }, skip: (page - 1) * pageSize, take: pageSize }),
  ]);
  res.json({ returns: await present(rows), ...pageMeta(page, pageSize, total) });
}));

returnsRouter.get("/:returnId", asyncHandler(async (req, res) => {
  const user = req.auth!.user;
  const r = await prisma.saleReturn.findFirst({ where: { id: Number(req.params.returnId), ...(user.role === "MANAGER" ? {} : { sale: { sellerId: user.id } }) }, include });
  if (!r) throw notFound("Return");
  res.json({ return: (await present([r]))[0] });
}));

// Request a return. Linked to the original sale; quantities are guarded against over-returning.
returnsRouter.post("/", validateBody(createSchema), asyncHandler(async (req, res) => {
  const user = req.auth!.user;
  const b = req.body as z.infer<typeof createSchema>;
  const ret = await prisma.$transaction(async tx => {
    await tx.$queryRaw(Prisma.sql`SELECT id FROM sales WHERE id = ${b.saleId} FOR UPDATE`);
    const sale = await tx.sale.findFirst({ where: { id: b.saleId, ...(user.role === "MANAGER" ? {} : { sellerId: user.id }) }, include: { items: true } });
    if (!sale) throw notFound("Sale");
    if (sale.status !== "COMPLETED") throw conflict("Only paid sales can be returned.");
    const claimed = await tx.returnItem.groupBy({ by: ["saleItemId"], where: { saleItemId: { in: sale.items.map(i => i.id) }, ret: { status: { in: ["REQUESTED", "APPROVED"] } } }, _sum: { quantity: true } });
    const lines = b.items.map(l => {
      const si = sale.items.find(i => i.id === l.saleItemId);
      if (!si) throw badRequest("An item does not belong to this sale.");
      const left = si.quantity - (claimed.find(c => c.saleItemId === si.id)?._sum.quantity ?? 0);
      if (l.quantity > left) throw conflict(`Only ${left} of ${si.productName} can still be returned.`);
      return { saleItemId: si.id, productId: si.productId, quantity: l.quantity, condition: l.condition, unitPrice: si.unitPrice, unitCost: si.unitCost };
    });
    return tx.saleReturn.create({ data: { saleId: sale.id, branchId: sale.branchId, reason: b.reason, requestedById: user.id, items: { create: lines } }, include });
  });
  await audit({ userId: user.id, action: "RETURN_REQUESTED", entity: "return", entityId: ret.id, metadata: { saleId: b.saleId, items: b.items }, ip: req.ip });
  res.status(201).json({ return: (await present([ret]))[0] });
}));

/**
 * Manager approval = the refund. The refund is calculated by the server from the original sale (never typed):
 * each returned line gets its share of the sale's discount and tax. When everything on a sale has been returned the refund
 * is capped so the total refunded never exceeds what the customer paid. Sellable items go back on the shelf; damaged ones
 * are quarantined in damagedQty and never become sellable stock.
 */
returnsRouter.post("/:returnId/approve", requireRole("MANAGER"), validateBody(approveSchema), asyncHandler(async (req, res) => {
  const user = req.auth!.user;
  const id = Number(req.params.returnId);
  const b = req.body as z.infer<typeof approveSchema>;

  const out = await prisma.$transaction(async tx => {
    const head = await tx.$queryRaw<{ status: string; saleId: number }[]>(Prisma.sql`SELECT status, "saleId" FROM "returns" WHERE id = ${id} FOR UPDATE`);
    if (!head[0]) throw notFound("Return");
    if (head[0].status !== "REQUESTED") throw conflict("This return has already been decided.");
    await tx.$queryRaw(Prisma.sql`SELECT id FROM sales WHERE id = ${head[0].saleId} FOR UPDATE`);

    const ret = await tx.saleReturn.findUniqueOrThrow({ where: { id }, include: { items: true, sale: { include: { items: true } } } });
    const sale = ret.sale;
    const condOf = (it: { id: number; condition: "SELLABLE" | "DAMAGED" }) => b.items?.find(x => x.returnItemId === it.id)?.condition ?? it.condition;
    if (b.items?.some(x => !ret.items.some(i => i.id === x.returnItemId))) throw badRequest("An item does not belong to this return.");

    const prior = await tx.refund.aggregate({ where: { saleId: sale.id }, _sum: { amount: true, taxAmount: true } });
    const priorAmount = new D(String(prior._sum.amount ?? 0)), priorTax = new D(String(prior._sum.taxAmount ?? 0));
    const approvedQty = await tx.returnItem.groupBy({ by: ["saleItemId"], where: { saleItemId: { in: sale.items.map(i => i.id) }, ret: { status: "APPROVED" } }, _sum: { quantity: true } });

    const net = sale.subtotal.sub(sale.discountAmount);
    const lines = ret.items.map(it => {
      const si = sale.items.find(s => s.id === it.saleItemId)!;
      const base = r2(si.lineTotal.mul(it.quantity).div(si.quantity));
      const disc = sale.subtotal.gt(0) ? r2(sale.discountAmount.mul(base).div(sale.subtotal)) : new D(0);
      const netBase = base.sub(disc);
      const tax = sale.taxAmount.gt(0) && net.gt(0) ? r2(sale.taxAmount.mul(netBase).div(net)) : new D(0);
      return { it, lineRefund: sale.taxMode === "EXCLUSIVE" ? netBase.add(tax) : netBase, tax };
    });
    let amount = lines.reduce((s, l) => s.add(l.lineRefund), new D(0));
    let taxAmount = lines.reduce((s, l) => s.add(l.tax), new D(0));
    const everythingReturned = sale.items.every(si => (approvedQty.find(a => a.saleItemId === si.id)?._sum.quantity ?? 0) + (ret.items.find(i => i.saleItemId === si.id)?.quantity ?? 0) === si.quantity);
    if (everythingReturned) { amount = sale.total.sub(priorAmount); taxAmount = sale.taxAmount.sub(priorTax); }
    if (amount.gt(sale.total.sub(priorAmount))) throw conflict("This refund would exceed what the customer paid for the sale.");

    await tx.refund.create({ data: { returnId: id, saleId: sale.id, amount, taxAmount, method: b.refundMethod, reference: b.reference ?? null, notes: b.notes ?? null, processedById: user.id } });

    for (const l of [...lines].sort((x, y) => x.it.productId - y.it.productId)) {
      const condition = condOf(l.it);
      if (condition === "SELLABLE") {
        await applyStockChange(tx, { branchId: ret.branchId, productId: l.it.productId, delta: l.it.quantity, type: "RETURN", userId: user.id, referenceType: "return", referenceId: id, reason: `Return for sale ${sale.saleNumber}` });
      } else {
        await tx.branchInventory.createMany({ data: [{ branchId: ret.branchId, productId: l.it.productId }], skipDuplicates: true });
        await tx.branchInventory.update({ where: { branchId_productId: { branchId: ret.branchId, productId: l.it.productId } }, data: { damagedQty: { increment: l.it.quantity } } });
      }
      await tx.returnItem.update({ where: { id: l.it.id }, data: { condition, lineRefund: l.lineRefund } });
    }
    await tx.saleReturn.update({ where: { id }, data: { status: "APPROVED", decidedById: user.id, decidedAt: new Date(), decisionNote: b.notes ?? null } });
    return { amount: amount.toFixed(2) };
  }, { timeout: 20_000 });

  await audit({ userId: user.id, action: "REFUND_APPROVED", entity: "return", entityId: id, metadata: { amount: out.amount, method: b.refundMethod }, ip: req.ip });
  const full = await prisma.saleReturn.findUniqueOrThrow({ where: { id }, include });
  res.json({ return: (await present([full]))[0] });
}));

returnsRouter.post("/:returnId/reject", requireRole("MANAGER"), validateBody(z.object({ reason: z.string().trim().min(3).max(255) })), asyncHandler(async (req, res) => {
  const id = Number(req.params.returnId);
  await prisma.$transaction(async tx => {
    const head = await tx.$queryRaw<{ status: string }[]>(Prisma.sql`SELECT status FROM "returns" WHERE id = ${id} FOR UPDATE`);
    if (!head[0]) throw notFound("Return");
    if (head[0].status !== "REQUESTED") throw conflict("This return has already been decided.");
    await tx.saleReturn.update({ where: { id }, data: { status: "REJECTED", decidedById: req.auth!.user.id, decidedAt: new Date(), decisionNote: req.body.reason } });
  });
  await audit({ userId: req.auth!.user.id, action: "RETURN_REJECTED", entity: "return", entityId: id, metadata: { reason: req.body.reason }, ip: req.ip });
  const full = await prisma.saleReturn.findUniqueOrThrow({ where: { id }, include });
  res.json({ return: (await present([full]))[0] });
}));

void forbidden;
