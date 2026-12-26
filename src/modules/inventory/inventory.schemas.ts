import { z } from "zod";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.");

export const addStockSchema = z.object({
  branchId: z.number().int().positive(),
  productId: z.number().int().positive(),
  quantity: z.number().int().min(1).max(1_000_000),
});

export const manualStockSaleSchema = z.object({
  branchId: z.number().int().positive(),
  requestId: z.string().uuid(),
  items: z.array(z.object({
    productId: z.number().int().positive(),
    quantity: z.number().int().min(1).max(1_000_000),
  })).min(1).max(200)
    .refine(items => new Set(items.map(item => item.productId)).size === items.length, "Each product can appear only once."),
});

export const adjustStockSchema = z.object({
  branchId: z.number().int().positive(),
  productId: z.number().int().positive(),
  newQuantity: z.number().int().min(0).max(1_000_000), // the physically counted quantity
});

export const damageStockSchema = z.object({
  branchId: z.number().int().positive(),
  productId: z.number().int().positive(),
  quantity: z.number().int().min(1).max(1_000_000),
});

export const distributeStockSchema = z.object({
  fromBranchId: z.number().int().positive(),
  toBranchId: z.number().int().positive(),
  productId: z.number().int().positive(),
  quantity: z.number().int().min(1).max(1_000_000),
}).refine(value => value.fromBranchId !== value.toBranchId, {
  message: "Choose a different destination branch.",
  path: ["toBranchId"],
});

export const inventoryQuery = z.object({
  branchId: z.coerce.number().int().positive().optional(),
  search: z.string().trim().max(100).optional(),
  categoryId: z.coerce.number().int().positive().optional(),
  status: z.enum(["all", "low", "out"]).default("all"),
});

export const distributionQuery = z.object({
  branchId: z.coerce.number().int().positive().optional(),
  productId: z.coerce.number().int().positive().optional(),
  from: date.optional(),
  to: date.optional(),
});

export const movementsQuery = z.object({
  branchId: z.coerce.number().int().positive().optional(),
  productId: z.coerce.number().int().positive().optional(),
  type: z.enum(["INITIAL_STOCK", "PURCHASE_RECEIVED", "SALE", "RETURN", "ADJUSTMENT", "TRANSFER_DISPATCHED", "TRANSFER_RECEIVED", "OTHER"]).optional(),
  from: date.optional(),
  to: date.optional(),
});
