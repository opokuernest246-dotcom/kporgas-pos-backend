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

const recordItemSchema = z.object({
  productId: z.number().int().positive(),
  quantity: z.number().int().min(0),
});
const recordSchema = z.object({
  recordDate: day.refine(notFuture, "Future dates are not allowed."),
  reference: z.string().trim().max(190).nullable().optional(),
  items: z.array(recordItemSchema).min(1, "Select at least one product."),
}).refine(v => new Set(v.items.map(item => item.productId)).size === v.items.length, "A product can only appear once in a record.");

const cashInSchema = z.object({
  cashDate: day.refine(notFuture, "Future dates are not allowed."),
  amount: money.refine(v => Number(v) >= 0, "Amount cannot be negative."),
});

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

fishingEquipmentRouter.get("/cash-ins", asyncHandler(async (req, res) => {
  const q = listQuery.parse(req.query);
  const where: Prisma.FishingEquipmentCashInWhereInput = {
    ...((q.from || q.to) && { cashDate: { ...(q.from && { gte: new Date(`${q.from}T00:00:00.000Z`) }), ...(q.to && { lte: new Date(`${q.to}T00:00:00.000Z`) }) } }),
  };
  const [total, rows] = await Promise.all([
    prisma.fishingEquipmentCashIn.count({ where }),
    prisma.fishingEquipmentCashIn.findMany({ where, orderBy: [{ cashDate: "desc" }, { createdAt: "desc" }], skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
  ]);
  res.json({
    cashIns: rows.map(row => ({
      id: row.id,
      cashDate: row.cashDate.toISOString().slice(0, 10),
      amount: row.amount.toFixed(2),
      createdAt: row.createdAt,
    })),
    ...pageMeta(q.page, q.pageSize, total),
  });
}));

fishingEquipmentRouter.post("/cash-ins", validateBody(cashInSchema), asyncHandler(async (req, res) => {
  const values = req.body as z.infer<typeof cashInSchema>;
  const row = await prisma.fishingEquipmentCashIn.create({
    data: {
      cashDate: new Date(`${values.cashDate}T00:00:00.000Z`),
      amount: values.amount,
      recordedById: req.auth!.user.id,
    },
  });
  await audit({ userId: req.auth!.user.id, action: "FISHING_EQUIPMENT_CASH_IN_CREATED", entity: "fishing_equipment_cash_in", entityId: row.id, metadata: { cashDate: values.cashDate, amount: row.amount.toFixed(2) }, ip: req.ip });
  res.status(201).json({ cashIn: { id: row.id, cashDate: values.cashDate, amount: row.amount.toFixed(2), createdAt: row.createdAt } });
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

const presentRecord = (record: {
  id: number;
  recordDate: Date;
  reference: string | null;
  totalAmount: Prisma.Decimal;
  createdAt: Date;
  updatedAt: Date;
  items: {
    productId: number;
    quantity: number;
    unitPrice: Prisma.Decimal;
    productAmount: Prisma.Decimal;
    product: { name: string };
  }[];
}) => ({
  id: record.id,
  recordDate: record.recordDate.toISOString().slice(0, 10),
  reference: record.reference,
  totalAmount: record.totalAmount.toFixed(2),
  createdAt: record.createdAt,
  updatedAt: record.updatedAt,
  items: record.items.map(item => ({
    productId: item.productId,
    productName: item.product.name,
    quantity: item.quantity,
    unitPrice: item.unitPrice.toFixed(2),
    productAmount: item.productAmount.toFixed(2),
  })),
});

const recordInclude = {
  items: { include: { product: { select: { name: true } } } },
} as const;

async function buildRecordItems(items: z.infer<typeof recordItemSchema>[]) {
  const productIds = items.map(item => item.productId);
  const products = await prisma.fishingEquipmentProduct.findMany({
    where: { id: { in: productIds }, isActive: true },
  });
  if (products.length !== productIds.length) throw badRequest("Choose only active registered Fishing Equipment products.");
  const productById = new Map(products.map(product => [product.id, product]));
  const prepared = items.map(item => {
    const product = productById.get(item.productId)!;
    return {
      productId: item.productId,
      quantity: item.quantity,
      unitPrice: product.unitPrice,
      productAmount: product.unitPrice.mul(item.quantity),
    };
  });
  const totalAmount = prepared.reduce((sum, item) => sum.add(item.productAmount), new Prisma.Decimal(0));
  return { prepared, totalAmount };
}

fishingEquipmentRouter.get("/records", asyncHandler(async (req, res) => {
  const q = listQuery.parse(req.query);
  const where: Prisma.FishingEquipmentRecordWhereInput = {
    ...((q.from || q.to) && { recordDate: { ...(q.from && { gte: new Date(`${q.from}T00:00:00.000Z`) }), ...(q.to && { lte: new Date(`${q.to}T00:00:00.000Z`) }) } }),
  };
  const [total, rows] = await Promise.all([
    prisma.fishingEquipmentRecord.count({ where }),
    prisma.fishingEquipmentRecord.findMany({
      where,
      include: recordInclude,
      orderBy: [{ recordDate: "desc" }, { createdAt: "desc" }],
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
    }),
  ]);
  res.json({ records: rows.map(presentRecord), ...pageMeta(q.page, q.pageSize, total) });
}));

fishingEquipmentRouter.post("/records", validateBody(recordSchema), asyncHandler(async (req, res) => {
  const values = req.body as z.infer<typeof recordSchema>;
  const { prepared, totalAmount } = await buildRecordItems(values.items);
  const record = await prisma.fishingEquipmentRecord.create({
    data: {
      recordDate: new Date(`${values.recordDate}T00:00:00.000Z`),
      reference: values.reference ?? null,
      totalAmount,
      recordedById: req.auth!.user.id,
      items: { create: prepared },
    },
    include: recordInclude,
  });
  await audit({ userId: req.auth!.user.id, action: "FISHING_EQUIPMENT_RECORD_CREATED", entity: "fishing_equipment_record", entityId: record.id, metadata: { recordDate: values.recordDate, itemCount: prepared.length, totalAmount: totalAmount.toFixed(2) }, ip: req.ip });
  res.status(201).json({ record: presentRecord(record) });
}));

fishingEquipmentRouter.patch("/records/:recordId", validateBody(recordSchema), asyncHandler(async (req, res) => {
  const id = Number(req.params.recordId);
  const before = await prisma.fishingEquipmentRecord.findUnique({ where: { id } });
  if (!before) throw notFound("Fishing Equipment record");
  const values = req.body as z.infer<typeof recordSchema>;
  const { prepared, totalAmount } = await buildRecordItems(values.items);
  const record = await prisma.$transaction(async tx => {
    await tx.fishingEquipmentRecordItem.deleteMany({ where: { recordId: id } });
    return tx.fishingEquipmentRecord.update({
      where: { id },
      data: {
        recordDate: new Date(`${values.recordDate}T00:00:00.000Z`),
        reference: values.reference ?? null,
        totalAmount,
        items: { create: prepared },
      },
      include: recordInclude,
    });
  });
  await audit({ userId: req.auth!.user.id, action: "FISHING_EQUIPMENT_RECORD_UPDATED", entity: "fishing_equipment_record", entityId: record.id, metadata: { recordDate: values.recordDate, itemCount: prepared.length, totalAmount: totalAmount.toFixed(2) }, ip: req.ip });
  res.json({ record: presentRecord(record) });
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
  const [rows, valuation, recordRows, recordValuation] = await Promise.all([
    prisma.fishingEquipmentActivity.findMany({ where, include: { product: { select: { id: true, name: true } } }, orderBy: [{ activityDate: "asc" }, { id: "asc" }] }),
    prisma.fishingEquipmentActivity.aggregate({
      where,
      _sum: { productAmount: true },
    }),
    prisma.fishingEquipmentRecord.findMany({
      where: { recordDate: { gte: new Date(`${q.from}T00:00:00.000Z`), lte: new Date(`${q.to}T00:00:00.000Z`) } },
      include: recordInclude,
      orderBy: [{ recordDate: "asc" }, { createdAt: "asc" }],
    }),
    prisma.fishingEquipmentRecordItem.aggregate({
      where: { record: { recordDate: { gte: new Date(`${q.from}T00:00:00.000Z`), lte: new Date(`${q.to}T00:00:00.000Z`) } } },
      _sum: { productAmount: true },
    }),
  ]);
  const breakdown = rows.map(a => ({
    id: a.id, date: a.activityDate.toISOString().slice(0, 10), productId: a.productId, productName: a.product.name,
    quantitySold: a.quantitySold, unitPrice: a.unitPrice.toFixed(2), productAmount: a.productAmount?.toFixed(2) ?? null,
    messagesReceived: a.messagesReceived, actualSalesAmount: a.actualSalesAmount?.toFixed(2) ?? null,
  }));
  const quantitySold = rows.reduce((sum, r) => sum + (r.quantitySold ?? 0), 0);
  const messagesReceived = rows.reduce((sum, r) => sum + r.messagesReceived, 0);
  const actualSalesAmount = rows.reduce((sum, r) => sum.add(r.actualSalesAmount ?? new Prisma.Decimal(0)), new Prisma.Decimal(0));
  const activityValuation = new Prisma.Decimal(String(valuation._sum.productAmount ?? 0));
  const recordValuationTotal = new Prisma.Decimal(String(recordValuation._sum.productAmount ?? 0));
  const savedRecordBreakdown = recordRows.map(record => presentRecord(record));
  res.json({
    period: { from: q.from, to: q.to },
    totals: { quantitySold, actualSalesAmount: actualSalesAmount.toFixed(2), messagesReceived, recordCount: rows.length, savedRecordCount: recordRows.length, totalProductValue: activityValuation.add(recordValuationTotal).toFixed(2) },
    breakdown,
    savedRecords: savedRecordBreakdown,
  });
}));
