import argon2 from "argon2";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/config/db.js";
import { app } from "../src/app.js";

const H = { "X-Requested-With": "XMLHttpRequest" };
const PW = "Test-Password-123!";
type Agent = ReturnType<typeof request.agent>;
let mgr: Agent, s1: Agent;
let b1 = 0, b2 = 0, P = 0;
const today = new Date().toISOString().slice(0, 10);
const bin = (res: any, cb: any) => { const c: Buffer[] = []; res.on("data", (x: Buffer) => c.push(x)); res.on("end", () => cb(null, Buffer.concat(c))); };

async function agentFor(email: string) {
  const a = request.agent(app);
  expect((await a.post("/api/auth/login").set(H).send({ email, password: PW })).status).toBe(200);
  return a;
}

/**
 * One branch-day with known numbers (cost 6, price 10):
 * +20 initial, +10 purchase, sell 4 (revenue 40), -1 adjustment, 5 transferred out, 1 sellable return (refund 10), expense 5.
 * Closing stock = 0 + 10 + 20 + 1 - 4 - 5 - 1 = 21.   Revenue = 40 - 10 = 30.   COGS = 24 - 6 = 18.   Gross = 12.   Net = 7.
 */
beforeAll(async () => {
  const hash = await argon2.hash(PW, { type: argon2.argon2id });
  b1 = (await prisma.branch.create({ data: { code: "TQ1", name: "TQ Branch" } })).id;
  b2 = (await prisma.branch.create({ data: { code: "TQ2", name: "TQ Other" } })).id;
  await prisma.user.createMany({ data: [
    { name: "Q Manager", email: "q-manager@test.local", passwordHash: hash, role: "MANAGER" },
    { name: "Q Seller", email: "q-seller@test.local", passwordHash: hash, role: "SELLER", branchId: b1 },
  ]});
  const cat = await prisma.category.create({ data: { name: "ZZQ Category" } });
  P = (await prisma.product.create({ data: { name: "ZZQ Item", categoryId: cat.id, costPrice: "6.00", sellingPrice: "10.00" } })).id;
  mgr = await agentFor("q-manager@test.local"); s1 = await agentFor("q-seller@test.local");

  await mgr.post("/api/inventory/add-stock").set(H).send({ branchId: b1, productId: P, quantity: 20 });
  const sup = await mgr.post("/api/suppliers").set(H).send({ name: "ZZQ Supplier" });
  const pur = await mgr.post("/api/purchases").set(H).send({ supplierId: sup.body.supplier.id, branchId: b1, purchaseDate: today, items: [{ productId: P, quantity: 10, unitCost: "6.00" }] });
  await mgr.post(`/api/purchases/${pur.body.purchase.id}/receive`).set(H).send({ items: [{ itemId: pur.body.purchase.items[0].id, quantity: 10 }] });
  const sale = await s1.post("/api/sales").set(H).send({ clientRequestId: randomUUID(), items: [{ productId: P, quantity: 4 }], payment: { method: "CASH", amountTendered: "40" } });
  await mgr.post("/api/inventory/adjust").set(H).send({ branchId: b1, productId: P, newQuantity: 25, reason: "Count" });
  const t = await mgr.post("/api/transfers").set(H).send({ fromBranchId: b1, toBranchId: b2, reason: "Restock", items: [{ productId: P, quantity: 5 }] });
  await mgr.post(`/api/transfers/${t.body.transfer.id}/approve`).set(H).send({});
  await mgr.post(`/api/transfers/${t.body.transfer.id}/dispatch`).set(H).send({});
  const ret = await s1.post("/api/returns").set(H).send({ saleId: sale.body.sale.id, reason: "Wrong size", items: [{ saleItemId: sale.body.sale.items[0].id, quantity: 1 }] });
  await mgr.post(`/api/returns/${ret.body.return.id}/approve`).set(H).send({ refundMethod: "CASH" });
  await mgr.post("/api/expenses").set(H).send({ branchId: b1, category: "MISCELLANEOUS", description: "Cleaning", amount: "5.00", expenseDate: today });
});

afterAll(async () => {
  await prisma.branchDailyClosing.deleteMany({ where: { branchId: { in: [b1, b2] } } });
  await prisma.refund.deleteMany({ where: { sale: { seller: { email: { startsWith: "q-" } } } } });
  await prisma.saleReturn.deleteMany({ where: { branchId: b1 } });
  await prisma.sale.deleteMany({ where: { seller: { email: { startsWith: "q-" } } } });
  await prisma.expense.deleteMany({ where: { branchId: b1 } });
  await prisma.stockTransfer.deleteMany({ where: { fromBranchId: b1 } });
  await prisma.purchase.deleteMany({ where: { supplier: { name: { startsWith: "ZZQ " } } } });
  await prisma.supplier.deleteMany({ where: { name: { startsWith: "ZZQ " } } });
  await prisma.stockMovement.deleteMany({ where: { product: { name: { startsWith: "ZZQ " } } } });
  await prisma.branchInventory.deleteMany({ where: { product: { name: { startsWith: "ZZQ " } } } });
  await prisma.product.deleteMany({ where: { name: { startsWith: "ZZQ " } } });
  await prisma.category.deleteMany({ where: { name: { startsWith: "ZZQ " } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: "q-" } } });
  await prisma.branch.deleteMany({ where: { code: { in: ["TQ1", "TQ2"] } } });
  await prisma.$disconnect();
});

describe("daily branch report", () => {
  it("balances the stock formula and matches the live stock", async () => {
    const r = (await mgr.get(`/api/reports/daily?branchId=${b1}&date=${today}`)).body;
    const row = r.stock.rows.find((x: { name: string }) => x.name === "ZZQ Item");
    expect(row).toMatchObject({ opening: 0, supplierReceived: 10, fromOtherBranches: 0, otherAdditions: 20, sellableReturns: 1, sold: 4, transferredOut: 5, otherDeductions: 1, closing: 21 });
    expect(r.stock.matchesCurrentStock).toBe(true);
    expect((await prisma.branchInventory.findUniqueOrThrow({ where: { branchId_productId: { branchId: b1, productId: P } } })).quantity).toBe(21);
  });

  it("reports sales, refunds and financials correctly, with transfers kept out of revenue", async () => {
    const r = (await mgr.get(`/api/reports/daily?branchId=${b1}&date=${today}`)).body;
    expect(r.sales).toMatchObject({ transactions: 1, totalSales: "40.00", cash: "40.00", mobileMoney: "0.00", card: "0.00", refunds: "10.00" });
    expect(r.financial).toMatchObject({ revenue: "30.00", cogs: "18.00", grossProfit: "12.00", expenses: "5.00", estimatedNetProfit: "7.00" });
    expect(r.transfers).toMatchObject({ dispatched: 1, stockInTransitUnits: 5 });
    expect(r.transfers.rows[0]).toMatchObject({ from: "TQ Branch", to: "TQ Other", status: "IN_TRANSIT" });
  });

  it("closes a day once, can reopen it, and refuses future days", async () => {
    expect((await mgr.post("/api/reports/daily/close").set(H).send({ branchId: b1, date: today })).status).toBe(200);
    expect((await mgr.post("/api/reports/daily/close").set(H).send({ branchId: b1, date: today })).status).toBe(409);
    expect((await mgr.get(`/api/reports/daily?branchId=${b1}&date=${today}`)).body.closing.status).toBe("CLOSED");
    expect((await mgr.post("/api/reports/daily/reopen").set(H).send({ branchId: b1, date: today })).status).toBe(200);
    expect((await mgr.post("/api/reports/daily/close").set(H).send({ branchId: b1, date: "2999-01-01" })).status).toBe(400);
    expect((await mgr.get(`/api/reports/daily/closings?branchId=${b1}`)).body.closings.length).toBe(1);
  });
});

describe("company reports", () => {
  it("calculates branch figures from real records and applies filters", async () => {
    const r = (await mgr.get(`/api/reports/company?from=${today}&to=${today}&branchId=${b1}`)).body;
    expect(r.byBranch[0]).toMatchObject({ transactions: 1, revenue: "30.00", cogs: "18.00", grossProfit: "12.00", estimatedNetProfit: "7.00" });
    expect(r.bestBranch.name).toBe("TQ Branch");
    expect(r.byPaymentMethod[0]).toMatchObject({ method: "CASH", amount: "40.00" });
    expect(r.topProducts[0]).toMatchObject({ name: "ZZQ Item", units: 4 });
    expect(r.inventory.inTransitUnits).toBeGreaterThanOrEqual(5);

    const card = (await mgr.get(`/api/reports/company?from=${today}&to=${today}&branchId=${b1}&paymentMethod=CARD`)).body;
    expect(card.totals.transactions).toBe(0);
    expect(card.totals.estimatedNetProfit).toBeNull(); // expenses are not shown when a payment-method filter is on
    const item = (await mgr.get(`/api/reports/company?from=${today}&to=${today}&branchId=${b1}&productId=${P}`)).body;
    expect(item.itemLevel).toBe(true);
    expect(item.totals).toMatchObject({ units: 4, revenue: "40.00", cogs: "24.00", grossProfit: "16.00" });
    expect((await mgr.get(`/api/reports/company?from=${today}&to=2020-01-01`)).status).toBe(400);
  });

  it("builds the dashboard and exports Excel and PDF from the same numbers", async () => {
    const dash = await mgr.get("/api/reports/dashboard");
    expect(dash.status).toBe(200);
    expect(dash.body.today).toHaveProperty("revenue");
    expect(dash.body.transfers.stockInTransitUnits).toBeGreaterThanOrEqual(5);
    const x = await mgr.get(`/api/reports/company/export?format=xlsx&from=${today}&to=${today}`).buffer().parse(bin);
    expect(x.headers["content-type"]).toContain("spreadsheetml");
    expect((x.body as Buffer).subarray(0, 2).toString()).toBe("PK");
    const p = await mgr.get(`/api/reports/daily/export?format=pdf&branchId=${b1}&date=${today}`).buffer().parse(bin);
    expect((p.body as Buffer).subarray(0, 4).toString()).toBe("%PDF");
  });
});
