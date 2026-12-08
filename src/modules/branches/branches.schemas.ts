import { z } from "zod";
const text = (max: number) => z.string().trim().max(max).transform(v => (v === "" ? null : v)).nullable().optional();

export const createBranchSchema = z.object({
  code: z.string().trim().min(2).max(20).regex(/^[A-Za-z0-9_-]+$/, "Use letters, numbers, - or _ only.").transform(v => v.toUpperCase()),
  name: z.string().trim().min(2).max(120),
  address: text(255),
  phone: text(30),
});

export const updateBranchSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  address: text(255),
  phone: text(30),
  isActive: z.boolean().optional(),
}).refine(v => Object.keys(v).length > 0, "Nothing to update.");
