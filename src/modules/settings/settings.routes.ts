import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/db.js";
import { requireRole } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { audit } from "../../utils/audit.js";
import { requireAuth } from "../../middleware/auth.js";
import { getOtherPaymentMethods, getTaxConfig } from "../sales/sales.service.js";

export const settingsRouter = Router();
settingsRouter.use(requireRole("MANAGER"));

const taxSchema = z.object({
  enabled: z.boolean(),
  name: z.string().trim().min(1).max(40),
  ratePercent: z.string().regex(/^\d{1,3}(\.\d{1,2})?$/, "Use at most 2 decimals.").refine(v => Number(v) <= 100, "Rate cannot exceed 100."),
  mode: z.enum(["EXCLUSIVE", "INCLUSIVE"]),
});

// Tax is OFF until the Manager turns it on. Changes apply to future sales only.
settingsRouter.get("/tax", asyncHandler(async (_req, res) => { res.json({ tax: await getTaxConfig(prisma) }); }));

settingsRouter.put("/tax", validateBody(taxSchema), asyncHandler(async (req, res) => {
  const before = await getTaxConfig(prisma);
  await prisma.systemSetting.upsert({
    where: { key: "tax" }, update: { value: req.body, updatedBy: req.auth!.user.id }, create: { key: "tax", value: req.body, updatedBy: req.auth!.user.id },
  });
  await audit({ userId: req.auth!.user.id, action: "SETTING_CHANGED", entity: "system_setting", entityId: "tax", metadata: { before, after: req.body }, ip: req.ip });
  res.json({ tax: req.body });
}));

const methodsSchema = z.object({
  other: z.array(z.string().trim().min(1).max(60)).max(10)
    .refine(v => new Set(v.map(x => x.toLowerCase())).size === v.length, "Each method name must be different."),
});

// "Other" payment methods the Manager allows (e.g. Bank transfer). The Seller confirms these manually; no provider is involved.
settingsRouter.get("/payment-methods", asyncHandler(async (_req, res) => { res.json({ other: await getOtherPaymentMethods(prisma) }); }));
settingsRouter.put("/payment-methods", validateBody(methodsSchema), asyncHandler(async (req, res) => {
  const before = await getOtherPaymentMethods(prisma);
  await prisma.systemSetting.upsert({ where: { key: "payment_methods" }, update: { value: req.body, updatedBy: req.auth!.user.id }, create: { key: "payment_methods", value: req.body, updatedBy: req.auth!.user.id } });
  await audit({ userId: req.auth!.user.id, action: "SETTING_CHANGED", entity: "system_setting", entityId: "payment_methods", metadata: { before, after: req.body.other }, ip: req.ip });
  res.json({ other: req.body.other });
}));

export const paymentMethodsRouter = Router();
paymentMethodsRouter.use(requireAuth);
paymentMethodsRouter.get("/", asyncHandler(async (_req, res) => { res.json({ other: await getOtherPaymentMethods(prisma) }); }));
