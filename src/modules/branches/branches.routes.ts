import { Router } from "express";
import { prisma } from "../../config/db.js";
import { requireAuth, requireBranchAccess, requireRole } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { audit } from "../../utils/audit.js";
import { conflict, notFound } from "../../utils/errors.js";
import { createBranchSchema, updateBranchSchema } from "./branches.schemas.js";

export const branchesRouter = Router();
branchesRouter.use(requireAuth);

const select = { id: true, code: true, name: true, address: true, phone: true, isActive: true } as const;

// Manager: every branch. Seller: only their own branch.
branchesRouter.get("/", asyncHandler(async (req, res) => {
  const { role, branchId } = req.auth!.user;
  const where = role === "MANAGER" ? {} : { id: branchId ?? -1 };
  const rows = await prisma.branch.findMany({
    where,
    select: { ...select, _count: { select: { users: { where: { role: "SELLER", isActive: true } } } } },
    orderBy: { id: "asc" },
  });
  res.json({ branches: rows.map(({ _count, ...b }) => ({ ...b, sellerCount: _count.users })) });
}));

// Adding a branch is data, not code: Branch 5 is just another row.
branchesRouter.post("/", requireRole("MANAGER"), validateBody(createBranchSchema), asyncHandler(async (req, res) => {
  const branch = await prisma.branch.create({ data: req.body, select });
  await audit({ userId: req.auth!.user.id, action: "BRANCH_CREATED", entity: "branch", entityId: branch.id, metadata: { code: branch.code, name: branch.name }, ip: req.ip });
  res.status(201).json({ branch });
}));

branchesRouter.get("/:branchId", requireBranchAccess("branchId"), asyncHandler(async (req, res) => {
  const branch = await prisma.branch.findUnique({ where: { id: Number(req.params.branchId) }, select });
  if (!branch) throw notFound("Branch");
  res.json({ branch });
}));

branchesRouter.patch("/:branchId", requireRole("MANAGER"), validateBody(updateBranchSchema), asyncHandler(async (req, res) => {
  const id = Number(req.params.branchId);
  const existing = await prisma.branch.findUnique({ where: { id }, select });
  if (!existing) throw notFound("Branch");
  if (req.body.isActive === false && existing.isActive) {
    const active = await prisma.user.count({ where: { branchId: id, role: "SELLER", isActive: true } });
    if (active > 0) throw conflict(`Reassign the ${active} active seller(s) before deactivating this branch.`);
  }
  const branch = await prisma.branch.update({ where: { id }, data: req.body, select });
  await audit({ userId: req.auth!.user.id, action: "BRANCH_UPDATED", entity: "branch", entityId: id, metadata: { before: existing, after: branch }, ip: req.ip });
  res.json({ branch });
}));
