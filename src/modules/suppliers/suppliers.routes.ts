import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/db.js";
import { requireRole } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { audit } from "../../utils/audit.js";
import { notFound } from "../../utils/errors.js";
import { pageMeta, pageQuery } from "../../utils/pagination.js";

export const suppliersRouter = Router();
suppliersRouter.use(requireRole("MANAGER"));

const text = (max: number) => z.string().trim().max(max).transform(v => (v === "" ? null : v)).nullable().optional();
const email = z.union([z.literal(""), z.string().trim().email().max(190)]).transform(v => (v === "" ? null : v)).nullable().optional();
const createSchema = z.object({ name: z.string().trim().min(2).max(150), phone: text(30), email, address: text(255) });
const updateSchema = createSchema.partial().extend({ isActive: z.boolean().optional() })
  .refine(v => Object.keys(v).length > 0, "Nothing to update.");

suppliersRouter.get("/", asyncHandler(async (req, res) => {
  const { page, pageSize } = pageQuery.parse(req.query);
  const { search, status } = z.object({ search: z.string().trim().max(100).optional(), status: z.enum(["active", "inactive", "all"]).default("all") }).parse(req.query);
  const where = { ...(search && { name: { contains: search } }), ...(status !== "all" && { isActive: status === "active" }) };
  const [total, suppliers] = await Promise.all([
    prisma.supplier.count({ where }),
    prisma.supplier.findMany({ where, orderBy: { name: "asc" }, skip: (page - 1) * pageSize, take: pageSize }),
  ]);
  res.json({ suppliers, ...pageMeta(page, pageSize, total) });
}));

suppliersRouter.post("/", validateBody(createSchema), asyncHandler(async (req, res) => {
  const supplier = await prisma.supplier.create({ data: req.body });
  await audit({ userId: req.auth!.user.id, action: "SUPPLIER_CREATED", entity: "supplier", entityId: supplier.id, metadata: { name: supplier.name }, ip: req.ip });
  res.status(201).json({ supplier });
}));

suppliersRouter.patch("/:supplierId", validateBody(updateSchema), asyncHandler(async (req, res) => {
  const id = Number(req.params.supplierId);
  if (!(await prisma.supplier.findUnique({ where: { id } }))) throw notFound("Supplier");
  const supplier = await prisma.supplier.update({ where: { id }, data: req.body });
  await audit({ userId: req.auth!.user.id, action: "SUPPLIER_UPDATED", entity: "supplier", entityId: id, metadata: { changed: Object.keys(req.body) }, ip: req.ip });
  res.json({ supplier });
}));
