import { z } from "zod";
import { money } from "../../utils/money.js";

export const createPurchaseSchema = z.object({
  invoiceRef: z.string().trim().max(255).transform(v => (v === "" ? null : v)).nullable().optional(),
  purchaseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD."),
  notes: z.string().trim().max(500).transform(v => (v === "" ? null : v)).nullable().optional(),
  items: z.array(z.object({
    productId: z.number().int().positive(),
    quantity: z.number().int().min(1).max(1_000_000),
    unitCost: money,
  })).min(1, "Add at least one product.").max(200),
}).refine(v => new Set(v.items.map(i => i.productId)).size === v.items.length, "Each product can appear only once.");

export const receivePurchaseSchema = z.object({
  items: z.array(z.object({ itemId: z.number().int().positive(), quantity: z.number().int().min(0).max(1_000_000) })).min(1),
}).refine(v => new Set(v.items.map(i => i.itemId)).size === v.items.length, "Each line can appear only once.")
  .refine(v => v.items.some(i => i.quantity > 0), "Enter a received quantity for at least one line.");

export const updatePurchaseSchema = z.object({
  invoiceRef: z.string().trim().max(255).transform(v => (v === "" ? null : v)).nullable(),
  purchaseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD."),
  items: z.array(z.object({
    itemId: z.number().int().positive().optional(),
    productId: z.number().int().positive(),
    quantity: z.number().int().min(1).max(1_000_000),
  })).min(1, "Keep at least one product on the purchase.").max(200),
}).refine(v => new Set(v.items.map(i => i.productId)).size === v.items.length, "Each product can appear only once.")
  .refine(v => new Set(v.items.flatMap(i => i.itemId === undefined ? [] : [i.itemId])).size
    === v.items.filter(i => i.itemId !== undefined).length, "Each purchase line can appear only once.");

export const listPurchasesQuery = z.object({
  status: z.enum(["ORDERED", "PARTIALLY_RECEIVED", "RECEIVED", "CANCELLED"]).optional(),
  branchId: z.coerce.number().int().positive().optional(),
});
