import argon2 from "argon2";
import { Router } from "express";
import { prisma } from "../../config/db.js";
import { requireRole } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { audit } from "../../utils/audit.js";
import { badRequest, conflict, notFound } from "../../utils/errors.js";
import { pageMeta, pageQuery } from "../../utils/pagination.js";
import { assignBranchSchema, createUserSchema, listUsersQuery, updateUserSchema } from "./users.schemas.js";

export const usersRouter = Router();
usersRouter.use(requireRole("MANAGER"));

const select = {
  id: true, name: true, email: true, role: true, branchId: true, isActive: true, lastLoginAt: true, createdAt: true,
  branch: { select: { id: true, code: true, name: true } },
} as const;

usersRouter.get("/", asyncHandler(async (req, res) => {
  const { page, pageSize } = pageQuery.parse(req.query);
  const q = listUsersQuery.parse(req.query);
  const where = {
    ...(q.role && { role: q.role }),
    ...(q.branchId && { branchId: q.branchId }),
    ...(q.search && { OR: [{ name: { contains: q.search } }, { email: { contains: q.search } }] }),
  };
  const [total, users] = await Promise.all([
    prisma.user.count({ where }),
    prisma.user.findMany({ where, select, orderBy: [{ role: "asc" }, { name: "asc" }], skip: (page - 1) * pageSize, take: pageSize }),
  ]);
  res.json({ users, ...pageMeta(page, pageSize, total) });
}));

usersRouter.post("/", validateBody(createUserSchema), asyncHandler(async (req, res) => {
  const body = req.body as ReturnType<typeof createUserSchema.parse>;
  if (body.role === "SELLER") {
    const branch = await prisma.branch.findUnique({ where: { id: body.branchId } });
    if (!branch || !branch.isActive) throw badRequest("Choose an active branch for this seller.");
  }
  const passwordHash = await argon2.hash(body.password, { type: argon2.argon2id });
  const branchId = body.role === "SELLER" ? body.branchId : null;
  const user = await prisma.$transaction(async tx => {
    const u = await tx.user.create({ data: { name: body.name, email: body.email, passwordHash, role: body.role, branchId }, select });
    if (branchId) await tx.branchAssignment.create({ data: { userId: u.id, branchId } });
    return u;
  });
  await audit({ userId: req.auth!.user.id, action: body.role === "SELLER" ? "SELLER_CREATED" : "MANAGER_CREATED", entity: "user", entityId: user.id, metadata: { email: user.email, branchId }, ip: req.ip });
  res.status(201).json({ user });
}));

usersRouter.patch("/:userId", validateBody(updateUserSchema), asyncHandler(async (req, res) => {
  const id = Number(req.params.userId);
  const actor = req.auth!.user;
  const existing = await prisma.user.findUnique({ where: { id }, select });
  if (!existing) throw notFound("User");
  if (id === actor.id && req.body.isActive === false) throw badRequest("You cannot deactivate your own account.");

  const { password, ...rest } = req.body as { name?: string; isActive?: boolean; password?: string };
  const data = { ...rest, ...(password && { passwordHash: await argon2.hash(password, { type: argon2.argon2id }) }) };
  const user = await prisma.user.update({ where: { id }, data, select });
  // Deactivation or password reset signs the person out everywhere.
  if (rest.isActive === false || password) await prisma.session.deleteMany({ where: { userId: id } });

  const action = password ? "PASSWORD_RESET" : rest.isActive === false ? "USER_DEACTIVATED" : rest.isActive === true ? "USER_REACTIVATED" : "USER_UPDATED";
  await audit({ userId: actor.id, action, entity: "user", entityId: id, metadata: { changed: Object.keys(req.body) }, ip: req.ip });
  res.json({ user });
}));

// Reassign a seller. Each seller has exactly one current branch; history is kept in branch_users.
usersRouter.post("/:userId/assign-branch", validateBody(assignBranchSchema), asyncHandler(async (req, res) => {
  const id = Number(req.params.userId);
  const { branchId } = req.body as { branchId: number };
  const user = await prisma.user.findUnique({ where: { id } });
  if (!user) throw notFound("User");
  if (user.role !== "SELLER") throw badRequest("Only sellers are assigned to a branch.");
  if (user.branchId === branchId) throw conflict("This seller is already assigned to that branch.");
  const target = await prisma.branch.findUnique({ where: { id: branchId } });
  if (!target || !target.isActive) throw badRequest("Choose an active branch.");

  const updated = await prisma.$transaction(async tx => {
    await tx.branchAssignment.updateMany({ where: { userId: id, endedAt: null }, data: { endedAt: new Date() } });
    await tx.branchAssignment.create({ data: { userId: id, branchId } });
    return tx.user.update({ where: { id }, data: { branchId }, select });
  });
  await audit({ userId: req.auth!.user.id, action: "SELLER_REASSIGNED", entity: "user", entityId: id, metadata: { from: user.branchId, to: branchId }, ip: req.ip });
  res.json({ user: updated });
}));
