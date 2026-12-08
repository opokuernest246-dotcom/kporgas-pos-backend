import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/db.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { audit } from "../../utils/audit.js";
import { notFound } from "../../utils/errors.js";
import { money } from "../../utils/money.js";
import { usableDiscountWhere } from "../sales/sales.service.js";

export const discountsRouter = Router();
discountsRouter.use(requireAuth);

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional().transform(v => (v ? v : null));
const base = z.object({
  name: z.string().trim().min(2).max(120),
  type: z.enum(["PERCENT", "FIXED"]),
  value: money.refine(v => Number(v) > 0, "Value must be above 0."),
  startsAt: day, endsAt: day, isActive: z.boolean().default(true),
});
const check = (v: { type?: string; value?: string }, ctx: z.RefinementCtx) => {
  if (v.type === "PERCENT" && v.value !== undefined && Number(v.value) > 100) ctx.addIssue({ code: "custom", path: ["value"], message: "A percentage cannot exceed 100." });
};
const createSchema = base.superRefine(check);
const updateSchema = base.partial().superRefine(check).refine(v => Object.keys(v).length > 0, "Nothing to update.");

const toData = (b: Partial<z.infer<typeof base>>) => ({
  ...b,
  ...(b.startsAt !== undefined && { startsAt: b.startsAt ? new Date(`${b.startsAt}T00:00:00.000Z`) : null }),
  ...(b.endsAt !== undefined && { endsAt: b.endsAt ? new Date(`${b.endsAt}T23:59:59.999Z`) : null }),
});
const present = (r: { id: number; name: string; type: string; value: { toFixed(n: number): string }; startsAt: Date | null; endsAt: Date | null; isActive: boolean }) => ({
  id: r.id, name: r.name, type: r.type, value: r.value.toFixed(2), isActive: r.isActive,
  startsAt: r.startsAt?.toISOString().slice(0, 10) ?? null, endsAt: r.endsAt?.toISOString().slice(0, 10) ?? null,
});

// Sellers only ever see rules they may apply right now.
discountsRouter.get("/", asyncHandler(async (req, res) => {
  const isManager = req.auth!.user.role === "MANAGER";
  const rules = await prisma.discountRule.findMany({ where: isManager ? {} : usableDiscountWhere(), orderBy: { name: "asc" } });
  res.json({ rules: rules.map(present) });
}));

discountsRouter.post("/", requireRole("MANAGER"), validateBody(createSchema), asyncHandler(async (req, res) => {
  const rule = await prisma.discountRule.create({ data: toData(req.body) as never });
  await audit({ userId: req.auth!.user.id, action: "DISCOUNT_RULE_CREATED", entity: "discount_rule", entityId: rule.id, metadata: { name: rule.name, type: rule.type, value: rule.value.toFixed(2) }, ip: req.ip });
  res.status(201).json({ rule: present(rule) });
}));

discountsRouter.patch("/:ruleId", requireRole("MANAGER"), validateBody(updateSchema), asyncHandler(async (req, res) => {
  const id = Number(req.params.ruleId);
  if (!(await prisma.discountRule.findUnique({ where: { id } }))) throw notFound("Discount rule");
  const rule = await prisma.discountRule.update({ where: { id }, data: toData(req.body) as never });
  await audit({ userId: req.auth!.user.id, action: "DISCOUNT_RULE_UPDATED", entity: "discount_rule", entityId: id, metadata: { changed: Object.keys(req.body) }, ip: req.ip });
  res.json({ rule: present(rule) });
}));
