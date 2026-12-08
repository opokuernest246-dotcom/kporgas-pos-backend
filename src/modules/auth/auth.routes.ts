import { Router } from "express";
import rateLimit from "express-rate-limit";
import { prisma } from "../../config/db.js";
import { env, isProd } from "../../config/env.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate.js";
import { audit } from "../../utils/audit.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { loginSchema, managerProfileSchema } from "./auth.schemas.js";
import * as svc from "./auth.service.js";

export const authRouter = Router();

const loginLimiter = rateLimit({
  windowMs: 15 * 60_000, limit: 20, standardHeaders: true, legacyHeaders: false,
  skip: () => env.NODE_ENV === "test",
  message: { error: { code: "RATE_LIMITED", message: "Too many sign-in attempts. Try again in 15 minutes." } },
});

const cookieOpts = { httpOnly: true, secure: isProd, sameSite: "lax" as const, path: "/" };

authRouter.post("/login", loginLimiter, validateBody(loginSchema), asyncHandler(async (req, res) => {
  const { token, expiresAt, user } = await svc.login(req.body.email, req.body.password, {
    ip: req.ip, userAgent: req.get("user-agent"),
  });
  res.cookie(env.SESSION_COOKIE_NAME, token, { ...cookieOpts, expires: expiresAt });
  res.json({ user });
}));

authRouter.post("/logout", requireAuth, asyncHandler(async (req, res) => {
  await svc.logout(req.auth!.sessionId, req.auth!.user.id, req.ip);
  res.clearCookie(env.SESSION_COOKIE_NAME, cookieOpts);
  res.status(204).end();
}));

authRouter.get("/me", requireAuth, (req, res) => {
  res.json({ user: req.auth!.user });
});

authRouter.patch("/profile", requireAuth, requireRole("MANAGER"), validateBody(managerProfileSchema), asyncHandler(async (req, res) => {
  const user = await prisma.user.update({
    where: { id: req.auth!.user.id },
    data: { phone: req.body.phone },
    select: { id: true, name: true, email: true, phone: true, role: true, branchId: true },
  });
  await audit({ userId: user.id, action: "MANAGER_PROFILE_UPDATED", entity: "user", entityId: user.id, metadata: { changed: ["phone"] }, ip: req.ip });
  res.json({ user });
}));
