import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/db.js";
import { requireRole } from "../../middleware/auth.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { notFound } from "../../utils/errors.js";
import { pageMeta, pageQuery } from "../../utils/pagination.js";
import { maskPhone, refreshSmsStatus } from "./sms.service.js";

export const smsLogsRouter = Router();
smsLogsRouter.use(requireRole("MANAGER"));

const q = z.object({
  status: z.enum(["QUEUED", "SUBMITTED", "DELIVERED", "FAILED"]).optional(),
  purpose: z.enum(["RECEIPT", "OTP", "OTHER", "LOW_STOCK"]).optional(),
  search: z.string().trim().max(20).optional(),
});

const present = (l: Awaited<ReturnType<typeof prisma.smsLog.findFirstOrThrow>> & { sale?: { saleNumber: string | null } | null }) => ({
  id: l.id, createdAt: l.createdAt, purpose: l.purpose, recipient: maskPhone(l.recipient), status: l.status, providerStatus: l.providerStatus,
  provider: l.provider, error: l.error, saleId: l.saleId, saleNumber: l.sale?.saleNumber ?? null, lastCheckedAt: l.lastCheckedAt,
});

smsLogsRouter.get("/", asyncHandler(async (req, res) => {
  const { page, pageSize } = pageQuery.parse(req.query);
  const f = q.parse(req.query);
  const where = { ...(f.status && { status: f.status }), ...(f.purpose && { purpose: f.purpose }), ...(f.search && { recipient: { contains: f.search } }) };
  const [total, rows] = await Promise.all([
    prisma.smsLog.count({ where }),
    prisma.smsLog.findMany({ where, orderBy: { id: "desc" }, skip: (page - 1) * pageSize, take: pageSize, include: { sale: { select: { saleNumber: true } } } }),
  ]);
  res.json({ logs: rows.map(present), ...pageMeta(page, pageSize, total) });
}));

smsLogsRouter.post("/:logId/refresh", asyncHandler(async (req, res) => {
  const log = await refreshSmsStatus(Number(req.params.logId));
  if (!log) throw notFound("SMS log");
  res.json({ status: log.status, providerStatus: log.providerStatus });
}));
