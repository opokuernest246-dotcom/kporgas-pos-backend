import { z } from "zod";
const name = z.string().trim().min(2).max(120);
const email = z.string().trim().toLowerCase().email().max(190);
const password = z.string().min(12, "Use at least 12 characters.").max(128);

export const createUserSchema = z.discriminatedUnion("role", [
  z.object({ role: z.literal("SELLER"), name, email, password, branchId: z.number().int().positive() }),
  z.object({ role: z.literal("MANAGER"), name, email, password }),
]);

export const updateUserSchema = z.object({
  name: name.optional(),
  isActive: z.boolean().optional(),
  password: password.optional(), // password reset by the Manager
}).refine(v => Object.keys(v).length > 0, "Nothing to update.");

export const assignBranchSchema = z.object({ branchId: z.number().int().positive() });

export const listUsersQuery = z.object({
  role: z.enum(["MANAGER", "SELLER"]).optional(),
  branchId: z.coerce.number().int().positive().optional(),
  search: z.string().trim().max(100).optional(),
});
