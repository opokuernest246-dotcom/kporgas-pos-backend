import argon2 from "argon2";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/config/db.js";
import { app } from "../src/app.js";

const H = { "X-Requested-With": "XMLHttpRequest" };
const PW = "Test-Password-123!";
type Agent = ReturnType<typeof request.agent>;
let mgr: Agent, s1: Agent, s2: Agent;
let b1 = 0, P = 0, saleId = 0, saleItemId = 0, companyOperationId = 0;

async function agentFor(email: string) {
  const a = request.agent(app);
  expect((await a.post("/api/auth/login").set(H).send({ email, password: PW })).status).toBe(200);
  return a;
}
const row = () => prisma.branchInventory.findUniqueOrThrow({ where: { branchId_productId: { branchId: b1, productId: P } } });
const sell = (a: Agent, quantity: number, extra: object = {}) =>
  a.post("/api/sales").set(H).send({ clientRequestId: randomUUID(), items: [{ productId: P, quantity }], payment: { method: "CASH", amountTendered: "1000" }, ...extra });
const ask = (a: Agent, sale: number, itemId: number, quantity: number, condition = "SELLABLE") =>
  a.post("/api/returns").set(H).send({ saleId: sale, reason: "Customer changed mind", items: [{ saleItemId: itemId, quantity, condition }] });
const approve = (id: number, body: object = {}) => mgr.post(`/api/returns/${id}/approve`).set(H).send({ refundMethod: "CASH", ...body });

beforeAll(async () => {
  const hash = await argon2.hash(PW, { type: argon2.argon2id });
  b1 = (await prisma.branch.create({ data: { code: "TR1", name: "TR Branch" } })).id;
  await prisma.user.createMany({ data: [
    { name: "R Manager", email: "r-manager@test.local", passwordHash: hash, role: "MANAGER" },
    { name: "R Seller 1", email: "r-seller1@test.local", passwordHash: hash, role: "SELLER", branchId: b1 },
    { name: "R Seller 2", email: "r-seller2@test.local", passwordHash: hash, role: "SELLER", branchId: b1 },
  ]});
  const cat = await prisma.category.create({ data: { name: "ZZR Category" } });
  P = (await prisma.product.create({ data: { name: "ZZR Item", categoryId: cat.id, costPrice: "4.00", sellingPrice: "10.00" } })).id;
  mgr = await agentFor("r-manager@test.local"); s1 = await agentFor("r-seller1@test.local"); s2 = await agentFor("r-seller2@test.local");
  await mgr.post("/api/inventory/add-stock").set(H).send({ branchId: b1, productId: P, quantity: 100 });
  const s = await sell(s1, 5);
  saleId = s.body.sale.id; saleItemId = s.body.sale.items[0].id;
});

afterAll(async () => {
  await prisma.refund.deleteMany({ where: { sale: { seller: { email: { startsWith: "r-" } } } } });
  await prisma.saleReturn.deleteMany({ where: { branchId: b1 } });
  await prisma.sale.deleteMany({ where: { seller: { email: { startsWith: "r-" } } } });
  await prisma.capitalOperation.deleteMany({ where: { branchId: b1 } });
  if (companyOperationId) await prisma.capitalOperation.deleteMany({ where: { id: companyOperationId } });
  await prisma.expense.deleteMany({ where: { branchId: b1 } });
  await prisma.stockMovement.deleteMany({ where: { product: { name: { startsWith: "ZZR " } } } });
  await prisma.branchInventory.deleteMany({ where: { product: { name: { startsWith: "ZZR " } } } });
  await prisma.product.deleteMany({ where: { name: { startsWith: "ZZR " } } });
  await prisma.category.deleteMany({ where: { name: { startsWith: "ZZR " } } });
  await prisma.discountRule.deleteMany({ where: { name: { startsWith: "ZZR " } } });
  await prisma.systemSetting.deleteMany({ where: { key: "tax" } });
  await prisma.user.deleteMany({ where: { email: { startsWith: "r-" } } });
  await prisma.branch.deleteMany({ where: { code: "TR1" } });
  await prisma.$disconnect();
});

describe("returns and refunds", () => {
  it("a request changes nothing until the Manager approves; over-returning is blocked", async () => {
    const stock = (await row()).quantity;
    const r = await ask(s1, saleId, saleItemId, 2);
    expect(r.status).toBe(201);
    expect(r.body.return).toMatchObject({ status: "REQUESTED", saleId });
    expect((await row()).quantity).toBe(stock);
    expect((await ask(s1, saleId, saleItemId, 4)).status).toBe(409); // 2 pending + 4 > 5 sold
    expect((await ask(s2, saleId, saleItemId, 1)).status).toBe(404); // not their sale
    expect((await s1.post(`/api/returns/${r.body.return.id}/approve`).set(H).send({ refundMethod: "CASH" })).status).toBe(403);
  });

  it("approval refunds from the original sale, restocks sellable items and keeps the sale", async () => {
    const pending = (await prisma.saleReturn.findFirstOrThrow({ where: { saleId, status: "REQUESTED" } })).id;
    const stock = (await row()).quantity;
    const a = await approve(pending);
    expect(a.status).toBe(200);
    expect(a.body.return).toMatchObject({ status: "APPROVED", refund: { amount: "20.00", method: "CASH" } });
    expect((await row()).quantity).toBe(stock + 2);
    expect(await prisma.stockMovement.findFirst({ where: { referenceType: "return", referenceId: String(pending) } })).toMatchObject({ type: "RETURN", quantityChange: 2 });
    expect(await prisma.sale.findUniqueOrThrow({ where: { id: saleId } })).toMatchObject({ status: "COMPLETED", total: expect.anything() });
    expect((await prisma.refund.findUniqueOrThrow({ where: { returnId: pending } })).saleId).toBe(saleId);
    expect((await approve(pending)).status).toBe(409);
  });

  it("damaged returns are quarantined, never added to sellable stock", async () => {
    const r = await ask(s1, saleId, saleItemId, 1, "DAMAGED");
    const before = await row();
    expect((await approve(r.body.return.id)).body.return.refund.amount).toBe("10.00");
    const after = await row();
    expect(after.quantity).toBe(before.quantity);
    expect(after.damagedQty).toBe(before.damagedQty + 1);
  });

  it("the final return refunds exactly what is left, never more than was paid", async () => {
    const r = await ask(s1, saleId, saleItemId, 2);
    expect((await approve(r.body.return.id)).body.return.refund.amount).toBe("20.00"); // 20 + 10 + 20 = 50.00
    const total = await prisma.refund.aggregate({ where: { saleId }, _sum: { amount: true } });
    expect(total._sum.amount!.toFixed(2)).toBe("50.00");
    expect((await ask(s1, saleId, saleItemId, 1)).status).toBe(409);
  });

  it("shares discount and tax proportionally on partial refunds", async () => {
    await mgr.put("/api/settings/tax").set(H).send({ enabled: true, name: "VAT", ratePercent: "10", mode: "EXCLUSIVE" });
    const rule = await mgr.post("/api/discount-rules").set(H).send({ name: "ZZR Ten", type: "PERCENT", value: "10" });
    const s = await sell(s1, 10, { discountRuleId: rule.body.rule.id });
    expect(s.body.sale).toMatchObject({ subtotal: "100.00", discountAmount: "10.00", taxAmount: "9.00", total: "99.00" });
    const r = await ask(s1, s.body.sale.id, s.body.sale.items[0].id, 5);
    expect((await approve(r.body.return.id, { refundMethod: "MOBILE_MONEY" })).body.return.refund).toMatchObject({ amount: "49.50", taxAmount: "4.50", method: "MOBILE_MONEY" });
    await mgr.put("/api/settings/tax").set(H).send({ enabled: false, name: "VAT", ratePercent: "0", mode: "EXCLUSIVE" });
  });

  it("a rejected return changes nothing", async () => {
    const stock = (await row()).quantity;
    const s = await sell(s1, 2);
    const r = await ask(s1, s.body.sale.id, s.body.sale.items[0].id, 1);
    const x = await mgr.post(`/api/returns/${r.body.return.id}/reject`).set(H).send({ reason: "Item used" });
    expect(x.body.return.status).toBe("REJECTED");
    expect((await row()).quantity).toBe(stock - 2);
    expect(await prisma.refund.count({ where: { returnId: r.body.return.id } })).toBe(0);
  });
});

describe("expenses", () => {
  let id = 0;
  const today = new Date().toISOString().slice(0, 10);
  it("only the Manager records them, per branch", async () => {
    expect((await s1.post("/api/expenses").set(H).send({ branchId: b1, category: "RENT", description: "x y", amount: "10", expenseDate: today })).status).toBe(403);
    const r = await mgr.post("/api/expenses").set(H).send({ branchId: b1, category: "TRANSPORTATION", description: "Fuel for delivery", amount: "45.50", expenseDate: today, reference: "R-1" });
    expect(r.status).toBe(201);
    id = r.body.expense.id;
    await mgr.post("/api/expenses").set(H).send({ branchId: b1, category: "RENT", description: "Shop rent", amount: "100.00", expenseDate: today });
    const list = await mgr.get(`/api/expenses?branchId=${b1}&from=${today}&to=${today}`);
    expect(list.body.totalAmount).toBe("145.50");
    expect((await mgr.post("/api/expenses").set(H).send({ branchId: b1, category: "RENT", description: "Bad", amount: "0", expenseDate: today })).status).toBe(400);
  });
  it("edits are audited and voided expenses leave the totals", async () => {
    expect((await mgr.patch(`/api/expenses/${id}`).set(H).send({ amount: "50.00" })).body.expense.amount).toBe("50.00");
    expect(await prisma.auditLog.count({ where: { action: "EXPENSE_UPDATED", entityId: String(id) } })).toBe(1);
    expect((await mgr.post(`/api/expenses/${id}/void`).set(H).send({ reason: "Entered twice" })).status).toBe(200);
    expect((await mgr.get(`/api/expenses?branchId=${b1}&from=${today}&to=${today}`)).body.totalAmount).toBe("100.00");
    expect((await mgr.post(`/api/expenses/${id}/void`).set(H).send({ reason: "again" })).status).toBe(409);
    expect((await mgr.patch(`/api/expenses/${id}`).set(H).send({ amount: "1" })).status).toBe(409);
  });
  it("exports to Excel", async () => {
    const r = await mgr.get(`/api/expenses/export?format=xlsx&branchId=${b1}`).buffer().parse((res, cb) => { const c: Buffer[] = []; res.on("data", (x: Buffer) => c.push(x)); res.on("end", () => cb(null, Buffer.concat(c))); });
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toContain("spreadsheetml");
    expect((r.body as Buffer).subarray(0, 2).toString()).toBe("PK"); // xlsx is a zip
  });
});

describe("capital tracking", () => {
  const today = new Date().toISOString().slice(0, 10);

  it("calculates new and actual capital for the selected branch and period", async () => {
    expect((await s1.post("/api/capital-tracking").set(H).send({})).status).toBe(403);
    const saved = await mgr.post("/api/capital-tracking").set(H).send({
      branchId: b1,
      periodStart: today,
      periodEnd: today,
      oldCapital: "1000.00",
      cashIn: "100.00",
      newLoad: "50.00",
      expenses: "25.00",
    });
    expect(saved.status).toBe(201);
    expect(saved.body.operation.newCapital).toBe("875.00");
    expect(saved.body.operation.actualCapital).toBe("925.00");

    const list = await mgr.get(`/api/capital-tracking?branchId=${b1}&from=${today}&to=${today}`);
    expect(list.status).toBe(200);
    expect(list.body.operations).toHaveLength(1);
    expect(list.body.operations[0].branchName).toBe("TR Branch");
  });

  it("creates a company-wide operation without a branch", async () => {
    const saved = await mgr.post("/api/capital-tracking").set(H).send({
      periodStart: today,
      periodEnd: today,
      oldCapital: "500.00",
      cashIn: "50.00",
      newLoad: "20.00",
      expenses: "10.00",
    });
    expect(saved.status).toBe(201);
    companyOperationId = saved.body.operation.id;
    expect(saved.body.operation).toMatchObject({
      branchId: null,
      branchName: "Company-wide",
      newCapital: "440.00",
      actualCapital: "460.00",
    });
  });

  it("rejects a period whose end comes before its start", async () => {
    const response = await mgr.post("/api/capital-tracking").set(H).send({
      branchId: b1,
      periodStart: "2026-12-16",
      periodEnd: "2026-12-15",
      oldCapital: "0",
      cashIn: "0",
      newLoad: "0",
      expenses: "0",
    });
    expect(response.status).toBe(400);
  });
});
