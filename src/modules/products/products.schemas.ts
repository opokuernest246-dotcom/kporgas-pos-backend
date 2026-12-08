import { z } from "zod";
import { money } from "../../utils/money.js";

const base = {
  name: z.string().trim().min(2).max(190),
  description: z.string().trim().max(2000).transform(v => (v === "" ? null : v)).nullable().optional(),
  categoryId: z.number().int().positive(),
  costPrice: money,
  sellingPrice: money.refine(v => Number(v) > 0, "Selling price must be greater than 0."),
  minStockLevel: z.number().int().min(0).max(1_000_000),
  isActive: z.boolean(),
};

export const createProductSchema = z.object({ ...base, minStockLevel: base.minStockLevel.default(0), isActive: base.isActive.default(true) });
export const updateProductSchema = z.object(base).partial().refine(v => Object.keys(v).length > 0, "Nothing to update.");

export const listProductsQuery = z.object({
  search: z.string().trim().max(100).optional(),
  categoryId: z.coerce.number().int().positive().optional(),
  status: z.enum(["active", "inactive", "all"]).default("active"),
});
