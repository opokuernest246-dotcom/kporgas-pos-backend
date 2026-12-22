import { Prisma } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/db.js";
import { requireRole } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { audit } from "../../utils/audit.js";
import { badRequest, conflict, notFound } from "../../utils/errors.js";
import { money } from "../../utils/money.js";
import { pageMeta, pageQuery } from "../../utils/pagination.js";

export const fishingEquipmentRouter = Router();
fishingEquipmentRouter.use(requireRole("MANAGER"));

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.");
const today = () => new Date().toISOString().slice(0, 10);
const notFuture = (value: string) => value <= today();

const productCreateSchema = z.object({
  name: z.string().trim().min(2).max(190),
  unitPrice: money.refine(v => Number(v) >= 0, "Unit price cannot be negative."),
  isActive: z.boolean().optional().default(true),
});
const productUpdateSchema = z.object({
  name: z.string().trim().min(2).max(190).optional(),
  unitPrice: money.refine(v => Number(v) >= 0, "Unit price cannot be negative.").optional(),
  isActive: z.boolean().optional(),
}).refine(v => Object.keys(v).length > 0, "Nothing to update.");

const activitySchema = z.object({
  productId: z.number().int().positive(),
  activityDate: day.refine(notFuture, "Future dates are not allowed."),
  quantitySold: z.number().int().min(0).nullable().optional(),
  messagesReceived: z.number().int().min(0).default(0),
  actualSalesAmount: money.refine(v => Number(v) >= 0, "Actual sales amount cannot be negative.").nullable().optional(),
}).superRefine((v, ctx) => {
  if (!v.quantitySold && v.quantitySold !== 0) return;
  if (v.quantitySold < 0) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["quantitySold"], message: "Quantity cannot be negative." });
});

const activityUpdateSchema = z.object({
  activityDate: day.refine(notFuture, "Future dates are not allowed.").optional(),
  quantitySold: z.number().int().min(0).nullable().optional(),
  messagesReceived: z.number().int().min(0).optional(),
  actualSalesAmount: money.refine(v => Number(v) >= 0, "Actual sales amount cannot be negative.").nullable().optional(),
}).refine(v => Object.keys(v).length > 0, "Nothing to update.");

const listQuery = pageQuery.extend({
  from: day.optional(),
  to: day.optional(),
}).superRefine((q, ctx) => {
  if (q.from && !notFuture(q.from)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["from"], message: "Future dates are not allowed." });
  if (q.to && !notFuture(q.to)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["to"], message: "Future dates are not allowed." });
  if (q.from && q.to && q.from > q.to) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["to"], message: "The end date must be on or after the start date." });
});

fishingEquipmentRouter.get("/products", asyncHandler(async (req, res) => {
  const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
  const status = req.query.status === "inactive" ? "inactive" : req.query.status === "all" ? "all" : "active";
  const where: Prisma.FishingEquipmentProductWhereInput = {
    ...(search && { name: { contains: search, mode: "insensitive" } }),
    ...(status !== "all" && { isActive: status === "active" }),
  };
  const rows = await prisma.fishingEquipmentProduct.findMany({ where, orderBy: { name: "asc" } });
  res.json({ products: rows.map(p => ({ id: p.id, name: p.name, unitPrice: p.unitPrice.toFixed(2), isActive: p.isActive, createdAt: p.createdAt })) });
}));

fishingEquipmentRouter.post("/products", validateBody(productCreateSchema), asyncHandler(async (req, res) => {
  const existing = await prisma.fishingEquipmentProduct.findFirst({
    where: { name: { equals: req.body.name, mode: "insensitive" } },
  });
  if (existing) throw conflict("A Fishing Equipment product with this name already exists.");
  const product = await prisma.fishingEquipmentProduct.create({
    data: { name: req.body.name, unitPrice: req.body.unitPrice, isActive: req.body.isActive, createdById: req.auth!.user.id },
  });
  await audit({ userId: req.auth!.user.id, action: "FISHING_EQUIPMENT_PRODUCT_CREATED", entity: "fishing_equipment_product", entityId: product.id, metadata: { name: product.name, unitPrice: product.unitPrice.toFixed(2) }, ip: req.ip });
  res.status(201).json({ product: { id: product.id, name: product.name, unitPrice: product.unitPrice.toFixed(2), isActive: product.isActive, createdAt: product.createdAt } });
}));

fishingEquipmentRouter.patch("/products/:productId", validateBody(productUpdateSchema), asyncHandler(async (req, res) => {
  const id = Number(req.params.productId);
  const before = await prisma.fishingEquipmentProduct.findUnique({ where: { id } });
  if (!before) throw notFound("Fishing Equipment product");
  if (req.body.name) {
    const duplicate = await prisma.fishingEquipmentProduct.findFirst({ where: { id: { not: id }, name: { equals: req.body.name, mode: "insensitive" } } });
    if (duplicate) throw conflict("A Fishing Equipment product with this name already exists.");
  }
  const product = await prisma.fishingEquipmentProduct.update({ where: { id }, data: req.body });
  res.json({ product: { id: product.id, name: product.name, unitPrice: product.unitPrice.toFixed(2), isActive: product.isActive, createdAt: product.createdAt } });
}));

fishingEquipmentRouter.get("/activities", asyncHandler(async (req, res) => {
  const q = listQuery.parse(req.query);
  const where: Prisma.FishingEquipmentActivityWhereInput = {
    ...((q.from || q.to) && { activityDate: { ...(q.from && { gte: new Date(`${q.from}T00:00:00.000Z`) }), ...(q.to && { lte: new Date(`${q.to}T00:00:00.000Z`) }) } }),
  };
  const [total, rows] = await Promise.all([
    prisma.fishingEquipmentActivity.count({ where }),
    prisma.fishingEquipmentActivity.findMany({ where, include: { product: { select: { id: true, name: true } } }, orderBy: [{ activityDate: "desc" }, { id: "desc" }], skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
  ]);
  const activities = rows.map(a => ({
    id: a.id, productId: a.productId, productName: a.product.name, activityDate: a.activityDate.toISOString().slice(0, 10),
    quantitySold: a.quantitySold, unitPrice: a.unitPrice.toFixed(2), productAmount: a.productAmount?.toFixed(2) ?? null,
    messagesReceived: a.messagesReceived, actualSalesAmount: a.actualSalesAmount?.toFixed(2) ?? null,
  }));
  res.json({ activities, ...pageMeta(q.page, q.pageSize, total) });
}));

fishingEquipmentRouter.post("/activities", validateBody(activitySchema), asyncHandler(async (req, res) => {
  const product = await prisma.fishingEquipmentProduct.findUnique({ where: { id: req.body.productId } });
  if (!product || !product.isActive) throw badRequest("Choose an active registered Fishing Equipment product.");
  const quantity = req.body.quantitySold ?? null;
  const productAmount = quantity === null ? null : product.unitPrice.mul(quantity);
  const activity = await prisma.fishingEquipmentActivity.create({
    data: {
      productId: product.id, activityDate: new Date(`${req.body.activityDate}T00:00:00.000Z`),
      quantitySold: quantity, unitPrice: product.unitPrice, productAmount,
      messagesReceived: req.body.messagesReceived, actualSalesAmount: req.body.actualSalesAmount ?? null,
      recordedById: req.auth!.user.id,
    },
  });
  await audit({ userId: req.auth!.user.id, action: "FISHING_EQUIPMENT_ACTIVITY_CREATED", entity: "fishing_equipment_activity", entityId: activity.id, metadata: { productId: product.id, activityDate: req.body.activityDate }, ip: req.ip });
  res.status(201).json({ activity: { id: activity.id, productId: activity.productId, activityDate: req.body.activityDate, quantitySold: activity.quantitySold, unitPrice: activity.unitPrice.toFixed(2), productAmount: activity.productAmount?.toFixed(2) ?? null, messagesReceived: activity.messagesReceived, actualSalesAmount: activity.actualSalesAmount?.toFixed(2) ?? null } });
}));

fishingEquipmentRouter.patch("/activities/:activityId", validateBody(activityUpdateSchema), asyncHandler(async (req, res) => {
  const id = Number(req.params.activityId);
  const before = await prisma.fishingEquipmentActivity.findUnique({ where: { id } });
  if (!before) throw notFound("Fishing Equipment activity");
  const quantitySold = req.body.quantitySold !== undefined ? req.body.quantitySold : before.quantitySold;
  const productAmount = quantitySold === null ? null : before.unitPrice.mul(quantitySold);
  const activity = await prisma.fishingEquipmentActivity.update({
    where: { id },
    data: {
      ...(req.body.activityDate && { activityDate: new Date(`${req.body.activityDate}T00:00:00.000Z`) }),
      ...(req.body.quantitySold !== undefined && { quantitySold }),
      ...(req.body.messagesReceived !== undefined && { messagesReceived: req.body.messagesReceived }),
      ...(req.body.actualSalesAmount !== undefined && { actualSalesAmount: req.body.actualSalesAmount }),
      productAmount,
    },
  });
  res.json({ activity: { id: activity.id, productId: activity.productId, quantitySold: activity.quantitySold, unitPrice: activity.unitPrice.toFixed(2), productAmount: activity.productAmount?.toFixed(2) ?? null, messagesReceived: activity.messagesReceived, actualSalesAmount: activity.actualSalesAmount?.toFixed(2) ?? null } });
}));

fishingEquipmentRouter.get("/report", asyncHandler(async (req, res) => {
  const q = listQuery.parse(req.query);
  if (!q.from || !q.to) throw badRequest("Choose both a start date and an end date.");
  const where: Prisma.FishingEquipmentActivityWhereInput = {
    activityDate: { gte: new Date(`${q.from}T00:00:00.000Z`), lte: new Date(`${q.to}T00:00:00.000Z`) },
  };
  const [rows, valuation] = await Promise.all([
    prisma.fishingEquipmentActivity.findMany({ where, include: { product: { select: { id: true, name: true } } }, orderBy: [{ activityDate: "asc" }, { id: "asc" }] }),
    prisma.fishingEquipmentActivity.aggregate({ _sum: { productAmount: true } }),
  ]);
  const breakdown = rows.map(a => ({
    id: a.id, date: a.activityDate.toISOString().slice(0, 10), productId: a.productId, productName: a.product.name,
    quantitySold: a.quantitySold, unitPrice: a.unitPrice.toFixed(2), productAmount: a.productAmount?.toFixed(2) ?? null,
    messagesReceived: a.messagesReceived, actualSalesAmount: a.actualSalesAmount?.toFixed(2) ?? null,
  }));
  const quantitySold = rows.reduce((sum, r) => sum + (r.quantitySold ?? 0), 0);
  const messagesReceived = rows.reduce((sum, r) => sum + r.messagesReceived, 0);
  const actualSalesAmount = rows.reduce((sum, r) => sum.add(r.actualSalesAmount ?? new Prisma.Decimal(0)), new Prisma.Decimal(0));
  res.json({
    period: { from: q.from, to: q.to },
    totals: { quantitySold, actualSalesAmount: actualSalesAmount.toFixed(2), messagesReceived, recordCount: rows.length, totalProductValue: new Prisma.Decimal(String(valuation._sum.productAmount ?? 0)).toFixed(2) },
    breakdown,
  });
}));
