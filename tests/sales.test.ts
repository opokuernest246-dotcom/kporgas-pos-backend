import argon2 from "argon2";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/config/db.js";
import { app } from "../src/app.js";

const H = { "X-Requested-With": "XMLHttpRequest" };
const PW = "Test-Password-123!";
type Agent = ReturnType<typeof request.agent>;
let mgr: Agent, s1: Agent, s1b: Agent, s2: Agent;
let bA = 0, bB = 0, P1 = 0, P2 = 0, P3 = 0, s1Id = 0;
const managerPhone = "+233241234568";

async function agentFor(email: string) {
  const a = request.agent(app);
  expect((await a.post("/api/auth/login").set(H).send({ email, password: PW })).status).toBe(200);
  return a;
}
const stock = async (branchId: number, productId: number) =>
  (await prisma.branchInventory.findUnique({ where: { branchId_productId: { branchId, productId } } }))?.quantity ?? null;
const sell = (a: Agent, body: Record<string, unknown>) =>
  a.post("/api/sales").set(H).send({ clientRequestId: randomUUID(), payment: { method: "CASH", amountTendered: "1000" }, ...body });
const setTax = (enabled: boolean, ratePercent = "10", mode = "EXCLUSIVE") =>
  mgr.put("/api/settings/tax").set(H).send({ enabled, name: "VAT", ratePercent, mode });
const waitForLowStockCount = async (minimum: number) => {
  const end = Date.now() + 3000;
  while (Date.now() < end) {
    const count = await prisma.smsLog.count({ where: { purpose: "LOW_STOCK", recipient: managerPhone } });
    if (count >= minimum) return count;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return prisma.smsLog.count({ where: { purpose: "LOW_STOCK", recipient: managerPhone } });
};

beforeAll(async () => {
  const hash = await argon2.hash(PW, { type: argon2.argon2id });
  bA = (await prisma.branch.create({ data: { code: "TS1", name: "TS Branch A" } })).id;
  bB = (await prisma.branch.create({ data: { code: "TS2", name: "TS Branch B" } })).id;
  await prisma.user.createMany({ data: [
    { name: "S Manager", email: "s-manager@test.local", phone: managerPhone, passwordHash: hash, role: "MANAGER" },
    { name: "S Seller 1", email: "s-seller1@test.local", passwordHash: hash, role: "SELLER", branchId: bA },
    { name: "S Seller 1b", email: "s-seller1b@test.local", passwordHash: hash, role: "SELLER", branchId: bA },
    { name: "S Seller 2", email: "s-seller2@test.local", passwordHash: hash, role: "SELLER", branchId: bB },
  ]});
  s1Id = (await prisma.user.findUniqueOrThrow({ where: { email: "s-seller1@test.local" } })).id;
  const cat = await prisma.category.create({ data: { name: "ZZS Category" } });
  P1 = (await prisma.product.create({ data: { name: "ZZS Alpha", categoryId: cat.id, costPrice: "6.00", sellingPrice: "10.00", minStockLevel: 2 } })).id;
  P2 = (await prisma.product.create({ data: { name: "ZZS Beta", categoryId: cat.id, costPrice: "3.00", sellingPrice: "5.50" } })).id;
  P3 = (await prisma.product.create({ data: { name: "ZZS Low Stock", categoryId: cat.id, costPrice: "2.00", sellingPrice: "4.00", minStockLevel: 2 } })).id;
  mgr = await agentFor("s-manager@test.local");
  s1 = await agentFor("s-seller1@test.local");
  s1b = await agentFor("s-seller1b@test.local");
  s2 = await agentFor("s-seller2@test.local");
  await mgr.post("/api/inventory/add-stock").set(H).send({ branchId: bA, productId: P1, quantity: 50 });
  await mgr.post("/api/inventory/add-stock").set(H).send({ branchId: bA, productId: P2, quantity: 10 });
  await mgr.post("/api/inventory/add-stock").set(H).send({ branchId: bA, productId: P3, quantity: 3 });
});

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { email: { startsWith: "s-" } }, select: { id: true } });
  await prisma.smsLog.deleteMany({ where: { sentById: { in: users.map(user => user.id) } } });
  await prisma.sale.deleteMany({ where: { seller: { email: { startsWith: "s-" } } } });
  await prisma.customer.deleteMany({ where: { phone: "+233241234567" } });
  await prisma.stockMovement.deleteMany({ where: { product: { name: { startsWith: "ZZS " } } } });
  await prisma.branchInventory.deleteMany({ where: { product: { name: { startsWith: "ZZS " } } } });
  await prisma.product.deleteMany({ where: { name: { startsWith: "ZZS " } } });
  await prisma.category.deleteMany({ where: { name: { startsWith: "ZZS " } } });
  await prisma.discountRule.deleteMany({ where: { name: { startsWith: "ZZS " } } });
  await prisma.systemSetting.deleteMany({ where: { key: "tax" } });
  await prisma.user.deleteMany({ where: { email: { startsWith: "s-" } } });
  await prisma.branch.deleteMany({ where: { code: { in: ["TS1", "TS2"] } } });
  await prisma.$disconnect();
});

describe("selling", () => {
  it("a sale at Branch A reduces only Branch A stock and snapshots prices", async () => {
    const before = (await stock(bA, P1))!;
    const r = await sell(s1, { items: [{ productId: P1, quantity: 3 }], payment: { method: "CASH", amountTendered: "50.00" }, customerPhone: "024 123 4567" });
    expect(r.status).toBe(201);
    expect(r.body.sale.total).toBe("30.00");
    expect(r.body.sale.payments[0]).toMatchObject({ status: "SUCCESSFUL", amountTendered: "50.00", changeGiven: "20.00" });
    expect(r.body.sale.customerPhone).toBe("+233241234567");
    expect(r.body.sale.saleNumber).toMatch(/^TS1-\d{6}$/);
    expect(await stock(bA, P1)).toBe(before - 3);
    expect(await stock(bB, P1)).toBeNull();
    const m = await prisma.stockMovement.findFirst({ where: { branchId: bA, productId: P1, type: "SALE" }, orderBy: { id: "desc" } });
    expect(m).toMatchObject({ quantityChange: -3, referenceType: "sale", referenceId: String(r.body.sale.id) });
  });

  it("sends one low-stock SMS on threshold crossing and rearms after restocking", async () => {
    const where = { purpose: "LOW_STOCK" as const, recipient: managerPhone };
    const baseline = await prisma.smsLog.count({ where });
    expect((await sell(s1, { items: [{ productId: P3, quantity: 1 }] })).status).toBe(201);
    expect(await waitForLowStockCount(baseline + 1)).toBe(baseline + 1);
    const first = await prisma.smsLog.findFirst({ where, orderBy: { id: "desc" } });
    expect(first?.content).toContain("ZZS Low Stock at TS Branch A: 2 left (min 2)");

    expect((await sell(s1, { items: [{ productId: P3, quantity: 1 }] })).status).toBe(201);
    expect(await prisma.smsLog.count({ where })).toBe(baseline + 1);

    expect((await mgr.post("/api/inventory/add-stock").set(H).send({
      branchId: bA, productId: P3, quantity: 2, reason: "Restock alert test",
    })).status).toBe(201);
    expect((await sell(s1, { items: [{ productId: P3, quantity: 1 }] })).status).toBe(201);
    expect(await waitForLowStockCount(baseline + 2)).toBe(baseline + 2);
  });

  it("price changes apply to future sales while history keeps the old price", async () => {
    const old = await sell(s1, { items: [{ productId: P1, quantity: 1 }] });
    expect(old.body.sale.items[0].unitPrice).toBe("10.00");
    await mgr.patch(`/api/products/${P1}`).set(H).send({ sellingPrice: "12.00" });
    const fresh = await sell(s1, { items: [{ productId: P1, quantity: 1 }] });
    expect(fresh.body.sale.items[0].unitPrice).toBe("12.00");
    const again = await s1.get(`/api/sales/${old.body.sale.id}`);
    expect(again.body.sale.items[0].unitPrice).toBe("10.00");
    await mgr.patch(`/api/products/${P1}`).set(H).send({ sellingPrice: "10.00" });
  });

  it("ignores prices and totals sent by the client", async () => {
    const r = await sell(s1, { items: [{ productId: P1, quantity: 1, unitPrice: 0.01 }], total: "0.01", subtotal: "0.01", discountAmount: "9" });
    expect(r.status).toBe(201);
    expect(r.body.sale.total).toBe("10.00");
  });

  it("rejects invalid quantities, bad phones and underpayment without touching stock", async () => {
    const before = await stock(bA, P1);
    for (const quantity of [0, -2, 1.5]) expect((await sell(s1, { items: [{ productId: P1, quantity }] })).status).toBe(400);
    expect((await sell(s1, { items: [{ productId: P1, quantity: 1 }], customerPhone: "123" })).status).toBe(400);
    const under = await sell(s1, { items: [{ productId: P1, quantity: 2 }], payment: { method: "CASH", amountTendered: "19.99" } });
    expect(under.status).toBe(400);
    expect(await stock(bA, P1)).toBe(before);
  });

  it("refuses to oversell and leaves no partial sale behind", async () => {
    const salesBefore = await prisma.sale.count({ where: { sellerId: s1Id } });
    const r = await sell(s1, { items: [{ productId: P1, quantity: 1 }, { productId: P2, quantity: 11 }] });
    expect(r.status).toBe(409);
    expect(await stock(bA, P2)).toBe(10);
    expect(await prisma.sale.count({ where: { sellerId: s1Id } })).toBe(salesBefore);
  });

  it("two sellers cannot sell the same last units at once", async () => {
    const results = await Promise.all([
      sell(s1, { items: [{ productId: P2, quantity: 6 }] }),
      sell(s1b, { items: [{ productId: P2, quantity: 6 }] }),
    ]);
    expect(results.map(r => r.status).sort()).toEqual([201, 409]);
    expect(await stock(bA, P2)).toBe(4);
  });

  it("a repeated request id never creates a second sale", async () => {
    const before = (await stock(bA, P1))!;
    const id = randomUUID();
    const body = { clientRequestId: id, items: [{ productId: P1, quantity: 1 }], payment: { method: "CASH", amountTendered: "10" } };
    const [a, b] = await Promise.all([s1.post("/api/sales").set(H).send(body), s1.post("/api/sales").set(H).send(body)]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.sale.id).toBe(b.body.sale.id);
    expect(await stock(bA, P1)).toBe(before - 1);
    const third = await s1.post("/api/sales").set(H).send(body);
    expect(third.body.duplicate).toBe(true);
    expect(await stock(bA, P1)).toBe(before - 1);
  });

  it("blocks selling stock the branch does not hold, and Managers cannot sell", async () => {
    expect((await sell(s2, { items: [{ productId: P1, quantity: 1 }] })).status).toBe(409);
    expect((await sell(mgr, { items: [{ productId: P1, quantity: 1 }] })).status).toBe(403);
  });
});

describe("discounts and tax", () => {
  it("has no discounts available until the Manager creates one", async () => {
    expect((await s1.get("/api/discount-rules")).body.rules).toEqual([]);
    expect((await sell(s1, { items: [{ productId: P1, quantity: 1 }], discountRuleId: 999999 })).status).toBe(400);
  });

  it("lets Sellers apply only Manager-defined, active, in-date rules", async () => {
    expect((await s1.post("/api/discount-rules").set(H).send({ name: "ZZS Hack", type: "PERCENT", value: "50" })).status).toBe(403);
    const ten = await mgr.post("/api/discount-rules").set(H).send({ name: "ZZS Ten", type: "PERCENT", value: "10" });
    expect(ten.status).toBe(201);
    const ruleId = ten.body.rule.id;
    expect((await mgr.post("/api/discount-rules").set(H).send({ name: "ZZS Bad", type: "PERCENT", value: "150" })).status).toBe(400);

    const p = await s1.post("/api/sales/preview").set(H).send({ items: [{ productId: P1, quantity: 1 }], discountRuleId: ruleId });
    expect(p.body).toMatchObject({ subtotal: "10.00", discountAmount: "1.00", total: "9.00", discountName: "ZZS Ten" });
    const sale = await sell(s1, { items: [{ productId: P1, quantity: 1 }], discountRuleId: ruleId });
    expect(sale.body.sale).toMatchObject({ discountAmount: "1.00", total: "9.00" });

    const expired = await mgr.post("/api/discount-rules").set(H).send({ name: "ZZS Old", type: "FIXED", value: "2", endsAt: "2020-01-01" });
    expect((await sell(s1, { items: [{ productId: P1, quantity: 1 }], discountRuleId: expired.body.rule.id })).status).toBe(400);
    await mgr.patch(`/api/discount-rules/${ruleId}`).set(H).send({ isActive: false });
    expect((await sell(s1, { items: [{ productId: P1, quantity: 1 }], discountRuleId: ruleId })).status).toBe(400);
  });

  it("adds or extracts tax only when the Manager enables it", async () => {
    const off = await s1.post("/api/sales/preview").set(H).send({ items: [{ productId: P1, quantity: 1 }] });
    expect(off.body).toMatchObject({ taxAmount: "0.00", total: "10.00", taxName: null });
    expect((await s1.put("/api/settings/tax").set(H).send({ enabled: true, name: "VAT", ratePercent: "10", mode: "EXCLUSIVE" })).status).toBe(403);

    await setTax(true, "10", "EXCLUSIVE");
    const ex = await sell(s1, { items: [{ productId: P1, quantity: 1 }] });
    expect(ex.body.sale).toMatchObject({ subtotal: "10.00", taxAmount: "1.00", total: "11.00", taxName: "VAT" });
    await setTax(true, "10", "INCLUSIVE");
    const inc = await sell(s1, { items: [{ productId: P1, quantity: 1 }] });
    expect(inc.body.sale).toMatchObject({ taxAmount: "0.91", total: "10.00" });
    await setTax(false);
    expect((await sell(s1, { items: [{ productId: P1, quantity: 1 }] })).body.sale.taxAmount).toBe("0.00");
  });
});

describe("sales visibility and summaries", () => {
  it("shows Sellers only their own sales", async () => {
    const mine = await s1b.get("/api/sales");
    expect(mine.body.sales.every((s: { seller: { id: number } }) => s.seller.id !== s1Id)).toBe(true);
    const theirs = await prisma.sale.findFirstOrThrow({ where: { sellerId: s1Id } });
    expect((await s1b.get(`/api/sales/${theirs.id}`)).status).toBe(404);
    expect((await s2.get(`/api/sales/${theirs.id}`)).status).toBe(404);
    expect((await s1.get(`/api/sales/${theirs.id}`)).status).toBe(200);
  });

  it("lets the Manager see every branch's sales", async () => {
    const r = await mgr.get(`/api/sales?branchId=${bA}&pageSize=100`);
    expect(r.status).toBe(200);
    const sellers = new Set(r.body.sales.map((s: { seller: { id: number } }) => s.seller.id));
    expect(sellers.size).toBeGreaterThanOrEqual(2);
  });

  it("summarises a seller's day from real records", async () => {
    const sum = await prisma.sale.aggregate({ where: { sellerId: s1Id, status: "COMPLETED" }, _sum: { total: true }, _count: true });
    const r = await s1.get("/api/sales/summary");
    expect(r.body.count).toBe(sum._count);
    expect(r.body.total).toBe(sum._sum.total!.toFixed(2));
    expect(r.body.byMethod[0].method).toBe("CASH");
    const m = await mgr.get("/api/sales/summary?period=month");
    expect(m.status).toBe(200);
  });
});
