import { Prisma } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/db.js";
import { requireRole } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate.js";
import { audit } from "../../utils/audit.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { badRequest } from "../../utils/errors.js";
import { money } from "../../utils/money.js";
import { pageMeta, pageQuery } from "../../utils/pagination.js";

export const capitalTrackingRouter = Router();
capitalTrackingRouter.use(requireRole("MANAGER"));

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.");
const today = () => new Date().toISOString().slice(0, 10);
const notFuture = (value: string) => value <= today();
const nonNegativeMoney = money.refine(v => Number(v) >= 0, "Amount cannot be negative.");
const createSchema = z.object({
  branchId: z.number().int().positive().optional(),
  periodStart: day.refine(notFuture, "Future dates are not allowed."),
  periodEnd: day.refine(notFuture, "Future dates are not allowed."),
  oldCapital: nonNegativeMoney,
  cashIn: nonNegativeMoney,
  newLoad: nonNegativeMoney,
  expenses: nonNegativeMoney,
}).refine(v => v.periodStart <= v.periodEnd, {
  path: ["periodEnd"],
  message: "The period end must be on or after the period start.",
});

const listQuery = pageQuery.extend({
  branchId: z.coerce.number().int().positive().optional(),
  from: day.optional(),
  to: day.optional(),
}).superRefine((v, ctx) => {
  if (v.from && !notFuture(v.from)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["from"], message: "Future dates are not allowed." });
  if (v.to && !notFuture(v.to)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["to"], message: "Future dates are not allowed." });
  if (v.from && v.to && v.from > v.to) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["to"], message: "The end date must be on or after the start date." });
});

const present = (operation: {
  id: number;
  branchId: number | null;
  periodStart: Date;
  periodEnd: Date;
  oldCapital: Prisma.Decimal;
  cashIn: Prisma.Decimal;
  newLoad: Prisma.Decimal;
  expenses: Prisma.Decimal;
  branch: { name: string } | null;
}) => {
  const newCapital = operation.oldCapital.sub(operation.cashIn).sub(operation.expenses);
  return {
    id: operation.id,
    branchId: operation.branchId,
    branchName: operation.branch?.name ?? "Company-wide",
    periodStart: operation.periodStart.toISOString().slice(0, 10),
    periodEnd: operation.periodEnd.toISOString().slice(0, 10),
    oldCapital: operation.oldCapital.toFixed(2),
    cashIn: operation.cashIn.toFixed(2),
    newLoad: operation.newLoad.toFixed(2),
    expenses: operation.expenses.toFixed(2),
    newCapital: newCapital.toFixed(2),
    actualCapital: newCapital.add(operation.newLoad).toFixed(2),
  };
};

const branchSelect = { branch: { select: { name: true } } } as const;

capitalTrackingRouter.get("/", asyncHandler(async (req, res) => {
  const q = listQuery.parse(req.query);
  const where: Prisma.CapitalOperationWhereInput = {
    ...(q.branchId && { branchId: q.branchId }),
    ...((q.from || q.to) && {
      periodStart: q.to ? { lte: new Date(`${q.to}T00:00:00.000Z`) } : undefined,
      periodEnd: q.from ? { gte: new Date(`${q.from}T00:00:00.000Z`) } : undefined,
    }),
  };
  const [total, rows] = await Promise.all([
    prisma.capitalOperation.count({ where }),
    prisma.capitalOperation.findMany({
      where,
      include: branchSelect,
      orderBy: [{ periodStart: "desc" }, { id: "desc" }],
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
    }),
  ]);
  res.json({ operations: rows.map(present), ...pageMeta(q.page, q.pageSize, total) });
}));

capitalTrackingRouter.post("/", validateBody(createSchema), asyncHandler(async (req, res) => {
  const values = req.body as z.infer<typeof createSchema>;
  if (values.branchId && !(await prisma.branch.findUnique({ where: { id: values.branchId } }))) {
    throw badRequest("Choose a valid branch.");
  }

  const operation = await prisma.capitalOperation.create({
    data: {
      ...values,
      branchId: values.branchId ?? null,
      periodStart: new Date(`${values.periodStart}T00:00:00.000Z`),
      periodEnd: new Date(`${values.periodEnd}T00:00:00.000Z`),
      recordedById: req.auth!.user.id,
    },
    include: branchSelect,
  });
  await audit({
    userId: req.auth!.user.id,
    action: "CAPITAL_OPERATION_CREATED",
    entity: "capital_operation",
    entityId: operation.id,
    metadata: {
      branchId: operation.branchId,
      periodStart: values.periodStart,
      periodEnd: values.periodEnd,
    },
    ip: req.ip,
  });
  res.status(201).json({ operation: present(operation) });
}));
