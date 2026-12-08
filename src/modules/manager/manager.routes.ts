import { Router } from "express";
import { prisma } from "../../config/db.js";
import { requireRole } from "../../middleware/auth.js";
import { asyncHandler } from "../../utils/asyncHandler.js";

export const managerRouter = Router();
managerRouter.use(requireRole("MANAGER"));

// Real counts only. Sales and stock figures arrive with the phases that create that data.
managerRouter.get("/overview", asyncHandler(async (_req, res) => {
  const [branches, sellers, products] = await Promise.all([
    prisma.branch.count({ where: { isActive: true } }),
    prisma.user.count({ where: { role: "SELLER", isActive: true } }),
    prisma.product.count({ where: { isActive: true } }),
  ]);
  res.json({ branches, sellers, products });
}));
