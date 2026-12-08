import { Prisma } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/db.js";
import { requireRole } from "../../middleware/auth.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { pageMeta, pageQuery } from "../../utils/pagination.js";

export const auditRouter = Router();
auditRouter.use(requireRole("MANAGER"));

const querySchema = pageQuery.extend({
  action: z.string().trim().max(60).optional(),
  entity: z.string().trim().max(60).optional(),
});

auditRouter.get("/", asyncHandler(async (req, res) => {
  const { page, pageSize, action, entity } = querySchema.parse(req.query);
  const where: Prisma.AuditLogWhereInput = {
    ...(action && { action: { contains: action } }),
    ...(entity && { entity: { contains: entity } }),
  };
  const [total, rows] = await Promise.all([
    prisma.auditLog.count({ where }),
    prisma.auditLog.findMany({
      where, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * pageSize, take: pageSize,
      include: { user: { select: { name: true } } },
    }),
  ]);
  res.json({
    logs: rows.map(log => ({
      id: log.id.toString(), createdAt: log.createdAt, actor: log.user?.name ?? (log.userId ? "Deleted user" : "System"),
      action: log.action, entity: log.entity, entityId: log.entityId, ip: log.ip, metadata: log.metadata,
    })),
    ...pageMeta(page, pageSize, total),
  });
}));
