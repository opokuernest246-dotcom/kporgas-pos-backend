import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/db.js";
import { requireRole } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { getTaxConfig } from "../sales/sales.service.js";
import type { Prisma } from "@prisma/client";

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
  const after = JSON.parse(JSON.stringify({ before, after: req.body })) as Prisma.InputJsonValue;
  res.json({ tax: req.body });
}));
