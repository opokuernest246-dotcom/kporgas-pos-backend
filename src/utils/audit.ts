import type { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";

export async function audit(p: {
  userId?: number | null; action: string; entity?: string; entityId?: string | number;
  metadata?: Prisma.InputJsonValue; ip?: string;
}) {
  await prisma.auditLog.create({ data: {
    userId: p.userId ?? null, action: p.action, entity: p.entity,
    entityId: p.entityId?.toString(), metadata: p.metadata, ip: p.ip,
  }});
}
