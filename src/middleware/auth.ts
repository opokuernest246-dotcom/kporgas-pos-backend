import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import type { Role } from "@prisma/client";
import { prisma } from "../config/db.js";
import { env } from "../config/env.js";
import { forbidden, unauthorized } from "../utils/errors.js";

export const hashToken = (t: string) => crypto.createHash("sha256").update(t).digest("hex");

/** Loads the session from the HTTP-only cookie (if any). Never rejects by itself. */
export async function attachSession(req: Request, _res: Response, next: NextFunction) {
  try {
    const token = req.cookies?.[env.SESSION_COOKIE_NAME];
    if (typeof token !== "string" || token.length < 20) return next();
    const s = await prisma.session.findUnique({
      where: { tokenHash: hashToken(token) },
      include: { user: true },
    });
    if (!s) return next();
    if (s.expiresAt < new Date() || !s.user.isActive) {
      await prisma.session.delete({ where: { id: s.id } }).catch(() => {});
      return next();
    }
    const { id, name, email, phone, role, branchId } = s.user;
    req.auth = { sessionId: s.id, user: { id, name, email, phone, role, branchId } };
    next();
  } catch (e) { next(e); }
}

export function requireAuth(req: Request, _res: Response, next: NextFunction) {
  if (!req.auth) return next(unauthorized());
  next();
}

export const requireRole = (...roles: Role[]) => (req: Request, _res: Response, next: NextFunction) => {
  if (!req.auth) return next(unauthorized());
  if (!roles.includes(req.auth.user.role)) return next(forbidden());
  next();
};

/** Managers may access any branch. Sellers only the branch they are currently assigned to. */
export const requireBranchAccess = (param = "branchId") => (req: Request, _res: Response, next: NextFunction) => {
  if (!req.auth) return next(unauthorized());
  const branchId = Number(req.params[param]);
  if (!Number.isInteger(branchId) || branchId <= 0) return next(forbidden());
  const { role, branchId: own } = req.auth.user;
  if (role === "MANAGER" || own === branchId) return next();
  next(forbidden("You can only access your assigned branch."));
};

/** CSRF defence for cookie auth: state-changing requests must carry a custom header.
 *  Browsers will not add it cross-site without a CORS preflight, which is restricted to CLIENT_ORIGIN. */
export function requireCustomHeader(req: Request, _res: Response, next: NextFunction) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  if (req.get("x-requested-with") !== "XMLHttpRequest") return next(forbidden("Missing required request header."));
  next();
}
