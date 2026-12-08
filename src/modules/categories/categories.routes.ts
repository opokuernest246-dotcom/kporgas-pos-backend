import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/db.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { audit } from "../../utils/audit.js";
import { conflict, notFound } from "../../utils/errors.js";

export const categoriesRouter = Router();
categoriesRouter.use(requireAuth);

const createSchema = z.object({ name: z.string().trim().min(2).max(120) });
const updateSchema = z.object({ name: z.string().trim().min(2).max(120).optional(), isActive: z.boolean().optional() })
  .refine(v => Object.keys(v).length > 0, "Nothing to update.");

categoriesRouter.get("/", asyncHandler(async (req, res) => {
  const isManager = req.auth!.user.role === "MANAGER";
  const categories = await prisma.category.findMany({
    where: isManager ? {} : { isActive: true }, orderBy: { name: "asc" },
    select: { id: true, name: true, isActive: true, _count: { select: { products: true } } },
  });
  res.json({ categories: categories.map(({ _count, ...c }) => ({ ...c, productCount: _count.products })) });
}));

categoriesRouter.post("/", requireRole("MANAGER"), validateBody(createSchema), asyncHandler(async (req, res) => {
  const category = await prisma.category.create({ data: req.body });
  await audit({ userId: req.auth!.user.id, action: "CATEGORY_CREATED", entity: "category", entityId: category.id, metadata: { name: category.name }, ip: req.ip });
  res.status(201).json({ category });
}));

categoriesRouter.patch("/:categoryId", requireRole("MANAGER"), validateBody(updateSchema), asyncHandler(async (req, res) => {
  const id = Number(req.params.categoryId);
  if (!(await prisma.category.findUnique({ where: { id } }))) throw notFound("Category");
  if (req.body.isActive === false) {
    const n = await prisma.product.count({ where: { categoryId: id, isActive: true } });
    if (n > 0) throw conflict(`Move or deactivate the ${n} active product(s) in this category first.`);
  }
  const category = await prisma.category.update({ where: { id }, data: req.body });
  await audit({ userId: req.auth!.user.id, action: "CATEGORY_UPDATED", entity: "category", entityId: id, metadata: req.body, ip: req.ip });
  res.json({ category });
}));
