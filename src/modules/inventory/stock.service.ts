import { Prisma, type StockMovementType } from "@prisma/client";
import { badRequest, conflict } from "../../utils/errors.js";

export type Tx = Prisma.TransactionClient;
export interface LockedStock { id: number; quantity: number; reservedQty: number }
export interface LowStockEvent { branchId: number; productId: number; productName: string; quantity: number; threshold: number }

async function lowStockCrossing(tx: Tx, p: { branchId: number; productId: number; before: number; after: number }) {
  const product = await tx.product.findUnique({ where: { id: p.productId }, select: { name: true, minStockLevel: true } });
  if (!product || p.before <= product.minStockLevel || p.after > product.minStockLevel) return undefined;
  return { branchId: p.branchId, productId: p.productId, productName: product.name, quantity: p.after, threshold: product.minStockLevel };
}

/** Locks the branch/product stock row (SELECT ... FOR UPDATE). Returns undefined when no row exists. */
export async function lockStock(tx: Tx, branchId: number, productId: number): Promise<LockedStock | undefined> {
  const rows = await tx.$queryRaw<LockedStock[]>(Prisma.sql`
    SELECT id, quantity, "reservedQty" FROM branch_inventory
    WHERE "branchId" = ${branchId} AND "productId" = ${productId} FOR UPDATE`);
  return rows[0];
}

/**
 * The only function that changes sellable stock. Must run inside a transaction.
 * - Row is locked first, so concurrent changes are serialized.
 * - Stock can never go negative or below units reserved for transfers.
 * - A positive change creates the branch stock row if needed; a negative change never does.
 * - Every call writes a stock_movements row with the resulting balance.
 */
export async function applyStockChange(tx: Tx, p: {
  branchId: number; productId: number; delta: number; type: StockMovementType;
  reason?: string | null; referenceType?: string; referenceId?: string | number; userId?: number | null;
}) {
  if (!Number.isInteger(p.delta) || p.delta === 0) throw badRequest("Quantity must be a whole number other than zero.");
  if (p.delta > 0) {
    await tx.branchInventory.createMany({ data: [{ branchId: p.branchId, productId: p.productId }], skipDuplicates: true });
  }
  const row = await lockStock(tx, p.branchId, p.productId);
  if (!row) throw conflict("This branch has no stock record for that product.");

  const after = row.quantity + p.delta;
  if (after < 0) throw conflict(`Not enough stock. Available: ${row.quantity - row.reservedQty}.`);
  if (after < row.reservedQty) throw conflict(`${row.reservedQty} unit(s) are held for pending payments or transfers; stock cannot drop below that.`);

  await tx.branchInventory.update({ where: { id: row.id }, data: { quantity: after } });
  const m = await tx.stockMovement.create({ data: {
    branchId: p.branchId, productId: p.productId, type: p.type, quantityChange: p.delta, balanceAfter: after,
    reason: p.reason ?? null, referenceType: p.referenceType, referenceId: p.referenceId?.toString(), createdById: p.userId ?? null,
  }});
  const lowStockEvent = p.type === "SALE"
    ? await lowStockCrossing(tx, { branchId: p.branchId, productId: p.productId, before: row.quantity, after })
    : undefined;
  return { before: row.quantity, after, movementId: m.id, lowStockEvent };
}

/** Holds units for a payment that is still pending. Other sellers then see them as unavailable. */
export async function reserveStock(tx: Tx, p: { branchId: number; productId: number; quantity: number }) {
  const row = await lockStock(tx, p.branchId, p.productId);
  if (!row) throw conflict("This branch has no stock record for that product.");
  const available = row.quantity - row.reservedQty;
  if (available < p.quantity) throw conflict(`Not enough stock. Available: ${Math.max(0, available)}.`);
  await tx.branchInventory.update({ where: { id: row.id }, data: { reservedQty: row.reservedQty + p.quantity } });
}

export async function releaseReservation(tx: Tx, p: { branchId: number; productId: number; quantity: number }) {
  const row = await lockStock(tx, p.branchId, p.productId);
  if (!row) return;
  await tx.branchInventory.update({ where: { id: row.id }, data: { reservedQty: Math.max(0, row.reservedQty - p.quantity) } });
}

/** A verified payment turns its reservation into a real stock deduction, with a SALE movement. */
export async function settleReservedSale(tx: Tx, p: { branchId: number; productId: number; quantity: number; saleId: number; userId?: number | null; reason?: string }) {
  const row = await lockStock(tx, p.branchId, p.productId);
  if (!row || row.reservedQty < p.quantity || row.quantity < p.quantity) throw conflict("Reserved stock is no longer available for this sale.");
  const after = row.quantity - p.quantity;
  await tx.branchInventory.update({ where: { id: row.id }, data: { quantity: after, reservedQty: row.reservedQty - p.quantity } });
  await tx.stockMovement.create({ data: {
    branchId: p.branchId, productId: p.productId, type: "SALE", quantityChange: -p.quantity, balanceAfter: after,
    reason: p.reason ?? null, referenceType: "sale", referenceId: String(p.saleId), createdById: p.userId ?? null,
  }});
  return lowStockCrossing(tx, { branchId: p.branchId, productId: p.productId, before: row.quantity, after });
}

/** Dispatch of an approved transfer: reserved units leave the sending branch (TRANSFER_DISPATCHED movement). */
export async function dispatchReservedStock(tx: Tx, p: { branchId: number; productId: number; quantity: number; transferId: number; userId: number; reason: string }) {
  const row = await lockStock(tx, p.branchId, p.productId);
  if (!row || row.reservedQty < p.quantity || row.quantity < p.quantity) throw conflict("The reserved stock is no longer available for this transfer.");
  const after = row.quantity - p.quantity;
  await tx.branchInventory.update({ where: { id: row.id }, data: { quantity: after, reservedQty: row.reservedQty - p.quantity } });
  await tx.stockMovement.create({ data: {
    branchId: p.branchId, productId: p.productId, type: "TRANSFER_DISPATCHED", quantityChange: -p.quantity, balanceAfter: after,
    reason: p.reason, referenceType: "transfer", referenceId: String(p.transferId), createdById: p.userId,
  }});
}
