import { Prisma } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/db.js";
import { requireRole } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { audit } from "../../utils/audit.js";
import { badRequest, conflict, notFound } from "../../utils/errors.js";
import { money } from "../../utils/money.js";
import { pageMeta, pageQuery } from "../../utils/pagination.js";
import { exportFormat, sendExport } from "../reports/export.js";

export const expensesRouter = Router();
expensesRouter.use(requireRole("MANAGER"));

const CATEGORIES = ["TRANSPORTATION", "ELECTRICITY", "RENT", "REPAIRS", "SALARIES", "MAINTENANCE", "MISCELLANEOUS"] as const;
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.");
const text = (n: number) => z.string().trim().max(n).transform(v => (v === "" ? null : v)).nullable().optional();
const base = z.object({
  category: z.enum(CATEGORIES), description: z.string().trim().min(2).max(255),
  amount: money.refine(v => Number(v) > 0, "Amount must be above 0."), expenseDate: day, reference: text(80), notes: text(500),
});
const createSchema = base.extend({ branchId: z.number().int().positive() });
const updateSchema = base.partial().refine(v => Object.keys(v).length > 0, "Nothing to update.");
const query = z.object({ branchId: z.coerce.number().int().positive().optional(), category: z.enum(CATEGORIES).optional(), from: day.optional(), to: day.optional(), includeVoided: z.enum(["true", "false"]).optional() });

const whereOf = (q: z.infer<typeof query>): Prisma.ExpenseWhereInput => ({
  ...(q.branchId && { branchId: q.branchId }), ...(q.category && { category: q.category }),
  ...((q.from || q.to) && { expenseDate: { ...(q.from && { gte: new Date(`${q.from}T00:00:00.000Z`) }), ...(q.to && { lte: new Date(`${q.to}T00:00:00.000Z`) }) } }),
  ...(q.includeVoided !== "true" && { voidedAt: null }),
});
const present = (e: Prisma.ExpenseGetPayload<{ include: { branch: { select: { name: true } } } }>) => ({
  id: e.id, branchId: e.branchId, branchName: e.branch.name, category: e.category, description: e.description, amount: e.amount.toFixed(2),
  expenseDate: e.expenseDate.toISOString().slice(0, 10), reference: e.reference, notes: e.notes, voided: !!e.voidedAt, voidReason: e.voidReason, createdAt: e.createdAt,
});
const inc = { branch: { select: { name: true } } } as const;

expensesRouter.get("/", asyncHandler(async (req, res) => {
  const { page, pageSize } = pageQuery.parse(req.query);
  const q = query.parse(req.query);
  const where = whereOf(q);
  const live = { ...where, voidedAt: null };
  const [total, rows, sum, byCat] = await Promise.all([
    prisma.expense.count({ where }),
    prisma.expense.findMany({ where, include: inc, orderBy: [{ expenseDate: "desc" }, { id: "desc" }], skip: (page - 1) * pageSize, take: pageSize }),
    prisma.expense.aggregate({ where: live, _sum: { amount: true } }),
    prisma.expense.groupBy({ by: ["category"], where: live, _sum: { amount: true } }),
  ]);
  res.json({ expenses: rows.map(present), totalAmount: new Prisma.Decimal(String(sum._sum.amount ?? 0)).toFixed(2),
    byCategory: byCat.map(c => ({ category: c.category, total: new Prisma.Decimal(String(c._sum.amount ?? 0)).toFixed(2) })), ...pageMeta(page, pageSize, total) });
}));

expensesRouter.get("/export", asyncHandler(async (req, res) => {
  const q = query.parse(req.query);
  const rows = await prisma.expense.findMany({ where: whereOf(q), include: inc, orderBy: [{ expenseDate: "asc" }, { id: "asc" }], take: 5000 });
  const total = rows.filter(r => !r.voidedAt).reduce((s, r) => s.add(r.amount), new Prisma.Decimal(0));
  await sendExport(res, exportFormat(req.query.format), "expenses", "Expense report", [
    { title: "Expenses", columns: [{ header: "Date", key: "date", width: 12 }, { header: "Branch", key: "branch" }, { header: "Category", key: "category" }, { header: "Description", key: "description", width: 34 },
        { header: "Reference", key: "reference" }, { header: "Amount (GHS)", key: "amount", width: 14 }, { header: "Voided", key: "voided", width: 8 }],
      rows: [...rows.map(r => ({ date: r.expenseDate.toISOString().slice(0, 10), branch: r.branch.name, category: r.category, description: r.description, reference: r.reference, amount: r.amount.toFixed(2), voided: r.voidedAt ? "yes" : "" })),
        { date: "", branch: "", category: "", description: "TOTAL (excluding voided)", reference: "", amount: total.toFixed(2), voided: "" }] },
  ]);
}));

expensesRouter.post("/", validateBody(createSchema), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof createSchema>;
  const branch = await prisma.branch.findUnique({ where: { id: b.branchId } });
  if (!branch) throw badRequest("Choose a branch.");
  const e = await prisma.expense.create({ data: { ...b, expenseDate: new Date(`${b.expenseDate}T00:00:00.000Z`), recordedById: req.auth!.user.id }, include: inc });
  await audit({ userId: req.auth!.user.id, action: "EXPENSE_CREATED", entity: "expense", entityId: e.id, metadata: { branchId: b.branchId, amount: e.amount.toFixed(2), category: b.category }, ip: req.ip });
  res.status(201).json({ expense: present(e) });
}));

expensesRouter.patch("/:expenseId", validateBody(updateSchema), asyncHandler(async (req, res) => {
  const id = Number(req.params.expenseId);
  const before = await prisma.expense.findUnique({ where: { id } });
  if (!before) throw notFound("Expense");
  if (before.voidedAt) throw conflict("A voided expense cannot be edited.");
  const b = req.body as z.infer<typeof updateSchema>;
  const e = await prisma.expense.update({ where: { id }, data: { ...b, ...(b.expenseDate && { expenseDate: new Date(`${b.expenseDate}T00:00:00.000Z`) }) }, include: inc });
  await audit({ userId: req.auth!.user.id, action: "EXPENSE_UPDATED", entity: "expense", entityId: id,
    metadata: { before: { amount: before.amount.toFixed(2), category: before.category, description: before.description }, after: { amount: e.amount.toFixed(2), category: e.category, description: e.description } }, ip: req.ip });
  res.json({ expense: present(e) });
}));

// Expenses are never deleted (they feed financial reports). A mistake is voided with a reason and excluded from totals.
expensesRouter.post("/:expenseId/void", validateBody(z.object({ reason: z.string().trim().min(3).max(255) })), asyncHandler(async (req, res) => {
  const id = Number(req.params.expenseId);
  const cur = await prisma.expense.findUnique({ where: { id } });
  if (!cur) throw notFound("Expense");
  if (cur.voidedAt) throw conflict("This expense is already voided.");
  const e = await prisma.expense.update({ where: { id }, data: { voidedAt: new Date(), voidReason: req.body.reason }, include: inc });
  await audit({ userId: req.auth!.user.id, action: "EXPENSE_VOIDED", entity: "expense", entityId: id, metadata: { reason: req.body.reason }, ip: req.ip });
  res.json({ expense: present(e) });
}));
