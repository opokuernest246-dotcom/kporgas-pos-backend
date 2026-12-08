import { z } from "zod";
/** Accepts "12.5", "12.50" or 12.5; at most 2 decimals; returned as a string so Prisma Decimal stays exact. */
export const money = z
  .union([z.string(), z.number()])
  .transform(v => String(v).trim())
  .pipe(z.string().regex(/^\d{1,10}(\.\d{1,2})?$/, "Enter an amount with at most 2 decimal places."));
