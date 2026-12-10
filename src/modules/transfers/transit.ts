import { Prisma } from "@prisma/client";
import { prisma } from "../../config/db.js";

/** Units dispatched but not yet received or written off. Counted once in the company stock position, never at both branches. */
export async function inTransitTotals() {
  const [r] = await prisma.$queryRaw<{ units: unknown; value: unknown }[]>(Prisma.sql`
    SELECT SUM(i."dispatchedQty" - i."receivedQty" - i."writtenOffQty") AS units,
           SUM((i."dispatchedQty" - i."receivedQty" - i."writtenOffQty") * COALESCE(i."unitCost", 0)) AS value
    FROM stock_transfer_items i JOIN stock_transfers t ON t.id = i."transferId"
    WHERE t.status IN ('IN_TRANSIT', 'PARTIALLY_RECEIVED')`);
  return { units: Number(r?.units ?? 0), value: new Prisma.Decimal(String(r?.value ?? 0)).toFixed(2) };
}
