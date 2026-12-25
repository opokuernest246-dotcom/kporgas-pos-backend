import { Prisma } from "@prisma/client";
import { Router } from "express";
import { prisma } from "../../config/db.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { audit } from "../../utils/audit.js";
import { badRequest, notFound } from "../../utils/errors.js";
import { pageMeta, pageQuery } from "../../utils/pagination.js";
import { createProductSchema, listProductsQuery, updateProductSchema } from "./products.schemas.js";

export const productsRouter = Router();
productsRouter.use(requireAuth);

const select = {
  id: true, name: true, categoryId: true, costPrice: true, sellingPrice: true,
  minStockLevel: true, isActive: true, createdAt: true, updatedAt: true,
  category: { select: { id: true, name: true } },
} as const;

/** Cost price is confidential: only the Manager ever receives it. */
function present<T extends { costPrice: unknown }>(p: T, isManager: boolean) {
  if (isManager) return p;
  const { costPrice: _omit, ...safe } = p;
  return safe;
}

// One shared catalogue for every branch. Sellers see active products only (branch stock joins in Phase 4).
productsRouter.get("/", asyncHandler(async (req, res) => {
  const isManager = req.auth!.user.role === "MANAGER";
  const { page, pageSize } = pageQuery.parse(req.query);
  const q = listProductsQuery.parse(req.query);
  const status = isManager ? q.status : "active";
  const searchTerms = q.search?.split(/\s+/).filter(Boolean) ?? [];
  const where: Prisma.ProductWhereInput = {
    ...(searchTerms.length > 0 && {
      AND: searchTerms.map(term => ({ name: { contains: term, mode: "insensitive" } })),
    }),
    ...(q.categoryId && { categoryId: q.categoryId }),
    ...(status !== "all" && { isActive: status === "active" }),
    ...(!isManager && { category: { isActive: true } }),
  };
  const [total, rows] = await Promise.all([
    prisma.product.count({ where }),
    prisma.product.findMany({ where, select, orderBy: { name: "asc" }, skip: (page - 1) * pageSize, take: pageSize }),
  ]);
  res.json({ products: rows.map(p => present(p, isManager)), ...pageMeta(page, pageSize, total) });
}));

productsRouter.get("/:productId", asyncHandler(async (req, res) => {
  const isManager = req.auth!.user.role === "MANAGER";
  const p = await prisma.product.findUnique({ where: { id: Number(req.params.productId) }, select });
  if (!p || (!isManager && !p.isActive)) throw notFound("Product");
  res.json({ product: present(p, isManager) });
}));

productsRouter.post("/", requireRole("MANAGER"), validateBody(createProductSchema), asyncHandler(async (req, res) => {
  const cat = await prisma.category.findUnique({ where: { id: req.body.categoryId } });
  if (!cat || !cat.isActive) throw badRequest("Choose an active category.");
  // Registering a product never creates branch stock; stock is added per branch in Phase 3.
  const product = await prisma.product.create({ data: req.body, select });
  await audit({ userId: req.auth!.user.id, action: "PRODUCT_CREATED", entity: "product", entityId: product.id,
    metadata: { name: product.name, sellingPrice: product.sellingPrice.toString() }, ip: req.ip });
  res.status(201).json({ product });
}));

productsRouter.patch("/:productId", requireRole("MANAGER"), validateBody(updateProductSchema), asyncHandler(async (req, res) => {
  const id = Number(req.params.productId);
  const before = await prisma.product.findUnique({ where: { id }, select });
  if (!before) throw notFound("Product");
  if (req.body.categoryId && req.body.categoryId !== before.categoryId) {
    const cat = await prisma.category.findUnique({ where: { id: req.body.categoryId } });
    if (!cat || !cat.isActive) throw badRequest("Choose an active category.");
  }
  const after = await prisma.product.update({ where: { id }, data: req.body, select });
  const userId = req.auth!.user.id;
  // Price changes affect future sales only; sale items will snapshot the price at sale time (Phase 4).
  if (!before.sellingPrice.equals(after.sellingPrice)) {
    await audit({ userId, action: "PRODUCT_PRICE_CHANGED", entity: "product", entityId: id,
      metadata: { from: before.sellingPrice.toString(), to: after.sellingPrice.toString() }, ip: req.ip });
  }
  if (!before.costPrice.equals(after.costPrice)) {
    await audit({ userId, action: "PRODUCT_COST_CHANGED", entity: "product", entityId: id,
      metadata: { from: before.costPrice.toString(), to: after.costPrice.toString() }, ip: req.ip });
  }
  await audit({ userId, action: "PRODUCT_UPDATED", entity: "product", entityId: id, metadata: { changed: Object.keys(req.body) }, ip: req.ip });
  res.json({ product: after });
}));
