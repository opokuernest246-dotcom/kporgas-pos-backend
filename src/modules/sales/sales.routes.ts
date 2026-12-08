import { Prisma } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/db.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { audit } from "../../utils/audit.js";
import { notFound } from "../../utils/errors.js";
import { pageMeta, pageQuery } from "../../utils/pagination.js";
import { createSaleSchema, previewSchema, salesQuery, receiptSmsSchema } from "./sales.schemas.js";
import * as svc from "./sales.service.js";
import { checkout } from "./checkout.service.js";
import { loadReceipt, sendReceiptSms } from "../receipts/receipts.service.js";
import { streamReceiptPdf } from "../receipts/receipts.pdf.js";
import { badRequest } from "../../utils/errors.js";

export const salesRouter = Router();
salesRouter.use(requireAuth);

const money2 = (v: unknown) => new Prisma.Decimal(String(v ?? 0)).toFixed(2);

// Today's (or this month's) totals. Seller: own sales, today only. Manager: company-wide or one branch.
salesRouter.get("/summary", asyncHandler(async (req, res) => {
  const user = req.auth!.user;
  const isManager = user.role === "MANAGER";
  const period = isManager ? z.enum(["today", "month"]).default("today").parse(req.query.period) : "today";
  const q = salesQuery.parse(req.query);
  const now = new Date();
  const start = period === "month" ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const where: Prisma.SaleWhereInput = { status: "COMPLETED", completedAt: { gte: start },
    ...(isManager ? (q.branchId ? { branchId: q.branchId } : {}) : { sellerId: user.id }) };

  const [agg, methods, branches] = await Promise.all([
    prisma.sale.aggregate({ where, _sum: { total: true, discountAmount: true, taxAmount: true }, _count: true }),
    prisma.payment.groupBy({ by: ["method"], where: { status: "SUCCESSFUL", sale: where }, _sum: { amount: true }, _count: true }),
    isManager ? prisma.sale.groupBy({ by: ["branchId"], where, _sum: { total: true }, _count: true }) : Promise.resolve([]),
  ]);
  const names = isManager ? new Map((await prisma.branch.findMany({ select: { id: true, name: true } })).map(b => [b.id, b.name])) : new Map<number, string>();
  res.json({
    period, count: agg._count, total: money2(agg._sum.total), discounts: money2(agg._sum.discountAmount), taxes: money2(agg._sum.taxAmount),
    byMethod: methods.map(m => ({ method: m.method, count: m._count, total: money2(m._sum.amount) })),
    byBranch: branches.map(b => ({ branchId: b.branchId, branchName: names.get(b.branchId) ?? "", count: b._count, total: money2(b._sum.total) })),
  });
}));

salesRouter.post("/preview", requireRole("SELLER"), validateBody(previewSchema), asyncHandler(async (req, res) => {
  res.json(await svc.preview(req.auth!.user, req.body));
}));

// Only Sellers sell, and always at their own assigned branch (taken from the session, never from the request).
// 201 = paid and complete, 202 = waiting for the customer to pay (Mobile Money / Card), 200 = repeat of an earlier request.
salesRouter.post("/", requireRole("SELLER"), validateBody(createSaleSchema), asyncHandler(async (req, res) => {
  const { sale, duplicate } = await checkout(req.auth!.user, req.body);
  if (!duplicate) {
    await audit({ userId: req.auth!.user.id, action: sale.status === "COMPLETED" ? "SALE_CREATED" : "SALE_PENDING_PAYMENT", entity: "sale", entityId: sale.id,
      metadata: { saleNumber: sale.saleNumber, branchId: sale.branchId, total: sale.total.toFixed(2), items: sale.items.length, method: sale.payments[0]?.method }, ip: req.ip });
  }
  res.status(duplicate ? 200 : sale.status === "COMPLETED" ? 201 : 202).json({ sale: svc.presentSale(sale), duplicate });
}));

salesRouter.get("/", asyncHandler(async (req, res) => {
  const user = req.auth!.user;
  const isManager = user.role === "MANAGER";
  const { page, pageSize } = pageQuery.parse(req.query);
  const q = salesQuery.parse(req.query);
  const where: Prisma.SaleWhereInput = {
    ...(isManager ? { ...(q.branchId && { branchId: q.branchId }), ...(q.sellerId && { sellerId: q.sellerId }) } : { sellerId: user.id }),
    ...(q.search && { saleNumber: { contains: q.search } }),
    ...((q.from || q.to) && { createdAt: {
      ...(q.from && { gte: new Date(`${q.from}T00:00:00.000Z`) }),
      ...(q.to && { lt: new Date(new Date(`${q.to}T00:00:00.000Z`).getTime() + 86_400_000) }),
    } }),
  };
  const [total, rows] = await Promise.all([
    prisma.sale.count({ where }),
    prisma.sale.findMany({ where, include: svc.saleInclude, orderBy: { id: "desc" }, skip: (page - 1) * pageSize, take: pageSize }),
  ]);
  res.json({ sales: rows.map(svc.presentSale), ...pageMeta(page, pageSize, total) });
}));

salesRouter.get("/:saleId", asyncHandler(async (req, res) => {
  const user = req.auth!.user;
  const sale = await prisma.sale.findFirst({
    where: { id: Number(req.params.saleId), ...(user.role === "MANAGER" ? {} : { sellerId: user.id }) }, include: svc.saleInclude,
  });
  if (!sale) throw notFound("Sale");
  res.json({ sale: svc.presentSale(sale) });
}));

const receiptView = (r: Awaited<ReturnType<typeof loadReceipt>>) => ({ ...r, sms: r.sms && { ...r.sms, recipient: r.sms.recipient } });

salesRouter.get("/:saleId/receipt", asyncHandler(async (req, res) => {
  const sale = await svc.getSaleForUser(req.auth!.user, Number(req.params.saleId));
  res.json({ receipt: receiptView(await loadReceipt(sale.id)) });
}));

salesRouter.get("/:saleId/receipt.pdf", asyncHandler(async (req, res) => {
  const sale = await svc.getSaleForUser(req.auth!.user, Number(req.params.saleId));
  streamReceiptPdf(await loadReceipt(sale.id), res);
}));

// Resend by SMS. Sellers: own sales only, limited number of sends. Managers: any sale.
salesRouter.post("/:saleId/receipt/sms", validateBody(receiptSmsSchema), asyncHandler(async (req, res) => {
  const user = req.auth!.user;
  const sale = await svc.getSaleForUser(user, Number(req.params.saleId));
  const to = req.body.phone ?? sale.customerPhone;
  if (!to) throw badRequest("Enter the customer's phone number.");
  const log = await sendReceiptSms(sale.id, { to, sentById: user.id, isManager: user.role === "MANAGER" });
  if (!sale.customerPhone && req.body.phone) {
    await prisma.sale.update({ where: { id: sale.id }, data: { customerPhone: req.body.phone } });
  }
  await audit({ userId: user.id, action: "RECEIPT_SMS_SENT", entity: "sale", entityId: sale.id, metadata: { status: log.status }, ip: req.ip });
  // SUBMITTED means the gateway accepted it. It is not proof of delivery; that only comes from the provider's status check.
  res.json({ sms: { id: log.id, status: log.status, error: log.error, recipient: log.recipient } });
}));
