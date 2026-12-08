import argon2 from "argon2";
import crypto from "node:crypto";
import { prisma } from "../../config/db.js";
import { env } from "../../config/env.js";
import { hashToken } from "../../middleware/auth.js";
import { audit } from "../../utils/audit.js";
import { AppError } from "../../utils/errors.js";

let dummyHash: Promise<string> | undefined;
const getDummyHash = () => (dummyHash ??= argon2.hash("not-a-real-password", { type: argon2.argon2id }));

const INVALID = () => new AppError(401, "INVALID_CREDENTIALS", "Email or password is incorrect.");

export async function login(email: string, password: string, ctx: { ip?: string; userAgent?: string }) {
  const user = await prisma.user.findUnique({ where: { email } });
  // Always run one hash verification so response time does not reveal whether the email exists.
  const ok = await argon2.verify(user?.passwordHash ?? (await getDummyHash()), password).catch(() => false);

  if (!user || !ok) {
    await audit({ userId: user?.id, action: "LOGIN_FAILED", entity: "user", entityId: user?.id, metadata: { email }, ip: ctx.ip });
    throw INVALID();
  }
  if (!user.isActive) {
    await audit({ userId: user.id, action: "LOGIN_BLOCKED_INACTIVE", entity: "user", entityId: user.id, ip: ctx.ip });
    throw new AppError(403, "ACCOUNT_DISABLED", "This account is deactivated. Contact the Manager.");
  }
  if (user.role === "SELLER") {
    const branch = user.branchId ? await prisma.branch.findUnique({ where: { id: user.branchId } }) : null;
    if (!branch || !branch.isActive) {
      throw new AppError(403, "NO_ACTIVE_BRANCH", "You are not assigned to an active branch. Contact the Manager.");
    }
  }

  const token = crypto.randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + env.SESSION_TTL_HOURS * 3600_000);
  await prisma.session.create({ data: {
    tokenHash: hashToken(token), userId: user.id, expiresAt,
    ip: ctx.ip, userAgent: ctx.userAgent?.slice(0, 255),
  }});
  await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
  await audit({ userId: user.id, action: "LOGIN_SUCCESS", entity: "user", entityId: user.id, ip: ctx.ip });

  return {
    token, expiresAt,
    user: { id: user.id, name: user.name, email: user.email, phone: user.phone, role: user.role, branchId: user.branchId },
  };
}

export async function logout(sessionId: string, userId: number, ip?: string) {
  await prisma.session.deleteMany({ where: { id: sessionId } });
  await audit({ userId, action: "LOGOUT", entity: "user", entityId: userId, ip });
}
