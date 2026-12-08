import { Prisma } from "@prisma/client";
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { prisma } from "../../config/db.js";
import { env } from "../../config/env.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { forbidden, notFound } from "../../utils/errors.js";
import { money } from "../../utils/money.js";
import { pageMeta, pageQuery } from "../../utils/pagination.js";
import { phoneOtpSendSchema, phoneOtpVerifySchema } from "../sales/sales.schemas.js";
import { getOtherPaymentMethods } from "../sales/sales.service.js";
import { mockSetOutcome } from "./mock.provider.js";
import { sendPhoneOtp, verifyPhoneOtp } from "./otp.service.js";
import { cancelPayment, manualReconcile, reconcilePayment } from "./payments.service.js";

/** Public endpoints (no session, no CSRF header): Hubtel callbacks and the mock checkout page. */
export const paymentsPublicRouter = Router();

// The callback URL contains an unguessable per-payment token. The body is NOT trusted: it only triggers a status check.
paymentsPublicRouter.post("/hubtel/callback/:token", asyncHandler(async (req, res) => {
  if (env.HUBTEL_CALLBACK_IPS) {
    const allowed = env.HUBTEL_CALLBACK_IPS.split(",").map(s => s.trim());
    if (!allowed.includes(req.ip ?? "")) throw forbidden("Callback source not allowed.");
  }
  const payment = await prisma.payment.findUnique({ where: { callbackToken: String(req.params.token) } });
  if (!payment) throw notFound("Payment");
  const r = await reconcilePayment(payment.id, { callback: req.body });
  res.json({ received: true, result: r.result });
}));

if (env.PAYMENTS_MODE === "mock") {
  // Development only (env validation forbids mock mode in production). Stands in for the customer approving/declining.
  paymentsPublicRouter.post("/mock/:reference/resolve", validateBody(z.object({ outcome: z.enum(["paid", "failed"]), amount: money.optional() })), asyncHandler(async (req, res) => {
    const payment = await prisma.payment.findUnique({ where: { reference: String(req.params.reference) } });
    if (!payment) throw notFound("Payment");
    mockSetOutcome(payment.reference!, req.body.outcome, req.body.amount);
    await reconcilePayment(payment.id, { callback: req.body.outcome === "failed" ? { ResponseCode: "2001", Data: { Description: "Mock: declined" } } : { ResponseCode: "0000" } });
    const fresh = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    res.json({ status: fresh.status });
  }));
}

export const paymentsRouter = Router();
paymentsRouter.use(requireAuth);

const otpLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 30, standardHeaders: true, legacyHeaders: false, skip: () => env.NODE_ENV === "test",
  message: { error: { code: "RATE_LIMITED", message: "Too many attempts. Try again later." } } });

// What the POS needs to know to offer the right payment options.
paymentsRouter.get("/config", asyncHandler(async (_req, res) => {
  res.json({ mode: env.PAYMENTS_MODE, requirePhoneOtp: env.PAYMENTS_REQUIRE_PHONE_OTP, otherMethods: await getOtherPaymentMethods(prisma) });
}));

paymentsRouter.post("/phone-otp/send", requireRole("SELLER"), otpLimiter, validateBody(phoneOtpSendSchema), asyncHandler(async (req, res) => {
  res.json(await sendPhoneOtp(req.body.phone, req.auth!.user.id));
}));
paymentsRouter.post("/phone-otp/verify", requireRole("SELLER"), otpLimiter, validateBody(phoneOtpVerifySchema), asyncHandler(async (req, res) => {
  res.json(await verifyPhoneOtp(req.body.phone, req.body.code));
}));

const listQuery = z.object({
  status: z.enum(["PENDING", "SUCCESSFUL", "FAILED", "CANCELLED", "REFUNDED"]).optional(),
  method: z.enum(["CASH", "MOBILE_MONEY", "CARD", "OTHER"]).optional(),
  branchId: z.coerce.number().int().positive().optional(),
});

paymentsRouter.get("/", requireRole("MANAGER"), asyncHandler(async (req, res) => {
  const { page, pageSize } = pageQuery.parse(req.query);
  const q = listQuery.parse(req.query);
  const where: Prisma.PaymentWhereInput = { ...(q.status && { status: q.status }), ...(q.method && { method: q.method }), ...(q.branchId && { sale: { branchId: q.branchId } }) };
  const [total, rows] = await Promise.all([
    prisma.payment.count({ where }),
    prisma.payment.findMany({ where, orderBy: { id: "desc" }, skip: (page - 1) * pageSize, take: pageSize,
      include: { sale: { select: { id: true, saleNumber: true, status: true, branch: { select: { name: true } }, seller: { select: { name: true } } } } } }),
  ]);
  res.json({ payments: rows.map(p => ({
    id: p.id, createdAt: p.createdAt, status: p.status, method: p.method, methodLabel: p.methodLabel, amount: p.amount.toFixed(2), reference: p.reference,
    provider: p.providerName, failureReason: p.failureReason, lastCheckedAt: p.lastCheckedAt, paidAt: p.paidAt,
    sale: { id: p.sale.id, saleNumber: p.sale.saleNumber, status: p.sale.status }, branchName: p.sale.branch.name, sellerName: p.sale.seller.name,
  })), ...pageMeta(page, pageSize, total) });
}));

// Polled by the POS while it waits for the customer.
paymentsRouter.get("/:paymentId", asyncHandler(async (req, res) => {
  const user = req.auth!.user;
  const p = await prisma.payment.findUnique({ where: { id: Number(req.params.paymentId) }, include: { sale: { select: { id: true, saleNumber: true, status: true, sellerId: true, total: true } } } });
  if (!p || (user.role !== "MANAGER" && p.sale.sellerId !== user.id)) throw notFound("Payment");
  res.json({ payment: { id: p.id, status: p.status, method: p.method, failureReason: p.failureReason, checkoutUrl: p.checkoutUrl,
    saleId: p.sale.id, saleNumber: p.sale.saleNumber, saleStatus: p.sale.status, total: p.sale.total.toFixed(2) } });
}));

paymentsRouter.post("/:paymentId/cancel", asyncHandler(async (req, res) => {
  await cancelPayment(req.auth!.user, Number(req.params.paymentId));
  res.json({ cancelled: true });
}));

paymentsRouter.post("/:paymentId/reconcile", requireRole("MANAGER"), asyncHandler(async (req, res) => {
  res.json(await manualReconcile(Number(req.params.paymentId)));
}));
