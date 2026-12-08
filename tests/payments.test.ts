import argon2 from "argon2";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/config/db.js";
import { app } from "../src/app.js";
import { buildReceiptSms } from "../src/modules/receipts/receipts.service.js";

const H = { "X-Requested-With": "XMLHttpRequest" };
const PW = "Test-Password-123!";
type Agent = ReturnType<typeof request.agent>;
let mgr: Agent, s1: Agent, s2: Agent, s3: Agent;
let bA = 0, bB = 0, GAMMA = 0, DELTA = 0, LOW = 0;
const phonesUsed: string[] = [];
const managerPhone = "+233241234569";

async function agentFor(email: string) {
  const a = request.agent(app);
  expect((await a.post("/api/auth/login").set(H).send({ email, password: PW })).status).toBe(200);
  return a;
}
const row = (branchId: number, productId: number) => prisma.branchInventory.findUniqueOrThrow({ where: { branchId_productId: { branchId, productId } } });
const randomPhone = () => { const p = `0245${String(Math.floor(Math.random() * 900000) + 100000)}`; phonesUsed.push(p); return p; };
const sell = (a: Agent, body: Record<string, unknown>) =>
  a.post("/api/sales").set(H).send({ clientRequestId: randomUUID(), payment: { method: "CASH", amountTendered: "1000" }, ...body });
const card = (a: Agent, items: unknown[]) => sell(a, { items, payment: { method: "CARD" } });

async function otpToken(a: Agent, phone: string) {
  const s = await a.post("/api/payments/phone-otp/send").set(H).send({ phone });
  expect(s.status).toBe(200);
  expect(s.body.devCode).toMatch(/^\d{6}$/);
  const v = await a.post("/api/payments/phone-otp/verify").set(H).send({ phone, code: s.body.devCode });
  expect(v.status).toBe(200);
  return v.body.otpToken as string;
}
async function momo(a: Agent, items: unknown[], phone = randomPhone()) {
  const otp = await otpToken(a, phone);
  return { res: await sell(a, { items, payment: { method: "MOBILE_MONEY", phone, channel: "mtn-gh", otpToken: otp } }), phone };
}
const paymentOf = (saleId: number) => prisma.payment.findFirstOrThrow({ where: { saleId } });
/** Stands in for the customer approving/declining. Public endpoint, like Hubtel's callback: no session, no custom header. */
const resolve = (reference: string, outcome: "paid" | "failed", amount?: string) =>
  request(app).post(`/api/payments/mock/${reference}/resolve`).send({ outcome, ...(amount && { amount }) });
const until = async <T,>(fn: () => Promise<T | null>, ms = 3000): Promise<T | null> => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise(r => setTimeout(r, 50)); }
  return null;
};

beforeAll(async () => {
  const hash = await argon2.hash(PW, { type: argon2.argon2id });
  bA = (await prisma.branch.create({ data: { code: "TP1", name: "TP Branch A" } })).id;
  bB = (await prisma.branch.create({ data: { code: "TP2", name: "TP Branch B" } })).id;
  await prisma.user.createMany({ data: [
    { name: "P Manager", email: "p-manager@test.local", phone: managerPhone, passwordHash: hash, role: "MANAGER" },
    { name: "P Seller 1", email: "p-seller1@test.local", passwordHash: hash, role: "SELLER", branchId: bA },
    { name: "P Seller 2", email: "p-seller2@test.local", passwordHash: hash, role: "SELLER", branchId: bA },
    { name: "P Seller 3", email: "p-seller3@test.local", passwordHash: hash, role: "SELLER", branchId: bB },
  ]});
  const cat = await prisma.category.create({ data: { name: "ZZP Category" } });
  GAMMA = (await prisma.product.create({ data: { name: "ZZP Gamma", categoryId: cat.id, costPrice: "12.00", sellingPrice: "20.00" } })).id;
  DELTA = (await prisma.product.create({ data: { name: "ZZP Delta", categoryId: cat.id, costPrice: "2.00", sellingPrice: "3.00" } })).id;
  LOW = (await prisma.product.create({ data: { name: "ZZP Low Stock", categoryId: cat.id, costPrice: "1.00", sellingPrice: "2.00", minStockLevel: 2 } })).id;
  mgr = await agentFor("p-manager@test.local");
  s1 = await agentFor("p-seller1@test.local");
  s2 = await agentFor("p-seller2@test.local");
  s3 = await agentFor("p-seller3@test.local");
  await mgr.post("/api/inventory/add-stock").set(H).send({ branchId: bA, productId: GAMMA, quantity: 100 });
  await mgr.post("/api/inventory/add-stock").set(H).send({ branchId: bA, productId: DELTA, quantity: 4 });
  await mgr.post("/api/inventory/add-stock").set(H).send({ branchId: bA, productId: LOW, quantity: 3 });
});

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { email: { startsWith: "p-" } }, select: { id: true } });
  const ids = users.map(u => u.id);
  await prisma.smsLog.deleteMany({ where: { sentById: { in: ids } } });
  await prisma.smsLog.deleteMany({ where: { sentById: { in: ids } } });
  await prisma.phoneOtp.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.sale.deleteMany({ where: { sellerId: { in: ids } } });
  await prisma.customer.deleteMany({ where: { phone: { in: [...phonesUsed.map(p => `+233${p.slice(1)}`), "+233249999999", "+233241112222", "+233240000008"] } } });
  await prisma.stockMovement.deleteMany({ where: { product: { name: { startsWith: "ZZP " } } } });
  await prisma.branchInventory.deleteMany({ where: { product: { name: { startsWith: "ZZP " } } } });
  await prisma.product.deleteMany({ where: { name: { startsWith: "ZZP " } } });
  await prisma.category.deleteMany({ where: { name: { startsWith: "ZZP " } } });
  await prisma.systemSetting.deleteMany({ where: { key: "payment_methods" } });
  await prisma.user.deleteMany({ where: { email: { startsWith: "p-" } } });
  await prisma.branch.deleteMany({ where: { code: { in: ["TP1", "TP2"] } } });
  await prisma.$disconnect();
});

describe("Mobile Money: nothing completes until the provider confirms", () => {
  it("stays pending and only reserves stock, then completes after verified payment", async () => {
    const before = await row(bA, GAMMA);
    const { res } = await momo(s1, [{ productId: GAMMA, quantity: 2 }]);
    expect(res.status).toBe(202);
    expect(res.body.sale).toMatchObject({ status: "PENDING_PAYMENT", total: "40.00" });
    const saleId = res.body.sale.id;
    const mid = await row(bA, GAMMA);
    expect(mid.quantity).toBe(before.quantity);            // not deducted yet
    expect(mid.reservedQty).toBe(before.reservedQty + 2);  // held for this customer
    expect((await s1.get(`/api/sales/${saleId}/receipt`)).status).toBe(409); // no receipt for an unpaid sale

    const p = await paymentOf(saleId);
    expect((await resolve(p.reference!, "paid")).status).toBe(200);
    const after = await row(bA, GAMMA);
    expect(after.quantity).toBe(before.quantity - 2);
    expect(after.reservedQty).toBe(before.reservedQty);
    expect(await prisma.sale.findUniqueOrThrow({ where: { id: saleId } })).toMatchObject({ status: "COMPLETED" });
    expect((await paymentOf(saleId)).status).toBe("SUCCESSFUL");
    const m = await prisma.stockMovement.findFirst({ where: { referenceType: "sale", referenceId: String(saleId) } });
    expect(m).toMatchObject({ type: "SALE", quantityChange: -2 });
    const rc = await s1.get(`/api/sales/${saleId}/receipt`);
    expect(rc.status).toBe(200);
    expect(rc.body.receipt.receiptNumber).toMatch(/^RC-TP1-\d{6}$/);
  });

  it("sends a low-stock SMS only after a pending sale is paid", async () => {
    const where = { purpose: "LOW_STOCK" as const, recipient: managerPhone };
    const baseline = await prisma.smsLog.count({ where });
    const { res } = await momo(s1, [{ productId: LOW, quantity: 1 }]);
    expect(res.status).toBe(202);
    expect(await prisma.smsLog.count({ where })).toBe(baseline);

    const payment = await paymentOf(res.body.sale.id);
    expect((await resolve(payment.reference!, "paid")).status).toBe(200);
    const count = await until(async () => {
      const current = await prisma.smsLog.count({ where });
      return current >= baseline + 1 ? current : null;
    });
    expect(count).toBe(baseline + 1);
    const alert = await prisma.smsLog.findFirst({ where, orderBy: { id: "desc" } });
    expect(alert?.content).toContain("ZZP Low Stock at TP Branch A: 2 left (min 2)");
  });

  it("a failed payment never completes the sale or deducts stock", async () => {
    const before = await row(bA, GAMMA);
    const { res } = await momo(s1, [{ productId: GAMMA, quantity: 3 }]);
    const p = await paymentOf(res.body.sale.id);
    await resolve(p.reference!, "failed");
    const after = await row(bA, GAMMA);
    expect(after).toMatchObject({ quantity: before.quantity, reservedQty: before.reservedQty });
    expect((await paymentOf(res.body.sale.id)).status).toBe("FAILED");
    expect((await prisma.sale.findUniqueOrThrow({ where: { id: res.body.sale.id } })).status).toBe("CANCELLED");
  });

  it("ignores a forged success callback because the provider says unpaid", async () => {
    const before = await row(bA, GAMMA);
    const { res } = await momo(s1, [{ productId: GAMMA, quantity: 1 }]);
    const p = await paymentOf(res.body.sale.id);
    const forged = await request(app).post(`/api/payments/hubtel/callback/${p.callbackToken}`).send({ ResponseCode: "0000", Message: "success", Data: { Amount: 20, ClientReference: p.reference } });
    expect(forged.status).toBe(200);
    expect((await paymentOf(res.body.sale.id)).status).toBe("PENDING");
    expect((await row(bA, GAMMA)).quantity).toBe(before.quantity);
    expect((await request(app).post("/api/payments/hubtel/callback/not-a-real-token").send({})).status).toBe(404);
    await resolve(p.reference!, "paid"); // now the provider really confirms it
    expect((await row(bA, GAMMA)).quantity).toBe(before.quantity - 1);
  });

  it("handles duplicate confirmations exactly once", async () => {
    const { res } = await momo(s1, [{ productId: GAMMA, quantity: 1 }]);
    const p = await paymentOf(res.body.sale.id);
    await resolve(p.reference!, "paid");
    const afterFirst = (await row(bA, GAMMA)).quantity;
    await Promise.all([resolve(p.reference!, "paid"), resolve(p.reference!, "paid"),
      request(app).post(`/api/payments/hubtel/callback/${p.callbackToken}`).send({ ResponseCode: "0000" })]);
    expect((await row(bA, GAMMA)).quantity).toBe(afterFirst);
    expect(await prisma.stockMovement.count({ where: { referenceType: "sale", referenceId: String(res.body.sale.id) } })).toBe(1);
    expect(await prisma.receipt.count({ where: { saleId: res.body.sale.id } })).toBe(1);
  });

  it("keeps the sale pending when the provider reports a different amount", async () => {
    const before = await row(bA, GAMMA);
    const { res } = await momo(s1, [{ productId: GAMMA, quantity: 1 }]);
    const p = await paymentOf(res.body.sale.id);
    await resolve(p.reference!, "paid", "1.00");
    const stuck = await paymentOf(res.body.sale.id);
    expect(stuck.status).toBe("PENDING");
    expect(stuck.failureReason).toMatch(/mismatch/i);
    expect((await row(bA, GAMMA)).quantity).toBe(before.quantity);
    await resolve(p.reference!, "paid", "20.00");
    expect((await row(bA, GAMMA)).quantity).toBe(before.quantity - 1);
  });

  it("requires a verified, single-use code for the customer's number", async () => {
    const phone = randomPhone();
    const items = [{ productId: GAMMA, quantity: 1 }];
    const noToken = await sell(s1, { items, payment: { method: "MOBILE_MONEY", phone, channel: "mtn-gh" } });
    expect(noToken.status).toBe(400);
    const sent = await s1.post("/api/payments/phone-otp/send").set(H).send({ phone });
    expect((await s1.post("/api/payments/phone-otp/verify").set(H).send({ phone, code: sent.body.devCode === "000000" ? "111111" : "000000" })).status).toBe(400);
    const v = await s1.post("/api/payments/phone-otp/verify").set(H).send({ phone, code: sent.body.devCode });
    const token = v.body.otpToken;
    const otherPhone = randomPhone();
    expect((await sell(s1, { items, payment: { method: "MOBILE_MONEY", phone: otherPhone, channel: "mtn-gh", otpToken: token } })).status).toBe(400); // bound to the verified number
    const ok = await sell(s1, { items, payment: { method: "MOBILE_MONEY", phone, channel: "mtn-gh", otpToken: token } });
    expect(ok.status).toBe(202);
    const reuse = await sell(s1, { items, payment: { method: "MOBILE_MONEY", phone, channel: "mtn-gh", otpToken: token } });
    expect(reuse.status).toBe(400);
    await resolve((await paymentOf(ok.body.sale.id)).reference!, "failed"); // release the reservation
    const log = await prisma.smsLog.findFirst({ where: { purpose: "OTP", recipient: `+233${phone.slice(1)}` } });
    expect(log?.content).not.toMatch(/\d{6}/); // the code is never stored in the SMS log
  });

  it("fails immediately when the provider rejects the number", async () => {
    const before = await row(bA, GAMMA);
    const { res } = await momo(s1, [{ productId: GAMMA, quantity: 1 }], "0240000008");
    expect(res.status).toBe(402);
    expect(res.body.error.code).toBe("PAYMENT_REJECTED");
    expect(await row(bA, GAMMA)).toMatchObject({ quantity: before.quantity, reservedQty: before.reservedQty });
  });
});

describe("Card checkout", () => {
  it("returns a checkout link and completes only after verified payment", async () => {
    const before = await row(bA, GAMMA);
    const r = await card(s1, [{ productId: GAMMA, quantity: 1 }]);
    expect(r.status).toBe(202);
    expect(r.body.sale.payments[0].checkoutUrl).toContain("/mock-pay/");
    expect((await row(bA, GAMMA)).quantity).toBe(before.quantity);
    const poll = await s1.get(`/api/payments/${r.body.sale.payments[0].id}`);
    expect(poll.body.payment.status).toBe("PENDING");
    await resolve((await paymentOf(r.body.sale.id)).reference!, "paid");
    expect((await s1.get(`/api/payments/${r.body.sale.payments[0].id}`)).body.payment.saleStatus).toBe("COMPLETED");
    expect((await row(bA, GAMMA)).quantity).toBe(before.quantity - 1);
  });

  it("holds reserved units so another seller cannot sell them, and frees them on cancel", async () => {
    const pending = await card(s1, [{ productId: DELTA, quantity: 4 }]); // all of Delta
    expect(pending.status).toBe(202);
    expect((await sell(s2, { items: [{ productId: DELTA, quantity: 1 }] })).status).toBe(409);
    const payId = pending.body.sale.payments[0].id;
    expect((await s2.post(`/api/payments/${payId}/cancel`).set(H)).status).toBe(404); // not their payment
    expect((await s1.post(`/api/payments/${payId}/cancel`).set(H)).status).toBe(200);
    expect((await row(bA, DELTA)).reservedQty).toBe(0);
    expect((await sell(s2, { items: [{ productId: DELTA, quantity: 1 }] })).status).toBe(201);
  });

  it("completes a late payment after cancel when stock is still free", async () => {
    const before = await row(bA, GAMMA);
    const r = await card(s1, [{ productId: GAMMA, quantity: 1 }]);
    await s1.post(`/api/payments/${r.body.sale.payments[0].id}/cancel`).set(H);
    expect((await prisma.sale.findUniqueOrThrow({ where: { id: r.body.sale.id } })).status).toBe("CANCELLED");
    await resolve((await paymentOf(r.body.sale.id)).reference!, "paid"); // customer paid anyway
    expect((await prisma.sale.findUniqueOrThrow({ where: { id: r.body.sale.id } })).status).toBe("COMPLETED");
    expect((await row(bA, GAMMA)).quantity).toBe(before.quantity - 1);
  });

  it("flags a late payment for review when the stock is gone", async () => {
    const left = (await row(bA, DELTA)).quantity; // 3 units left of Delta
    const r = await card(s1, [{ productId: DELTA, quantity: left }]);
    await s1.post(`/api/payments/${r.body.sale.payments[0].id}/cancel`).set(H);
    expect((await sell(s2, { items: [{ productId: DELTA, quantity: left }] })).status).toBe(201); // someone else buys it
    await resolve((await paymentOf(r.body.sale.id)).reference!, "paid");
    const p = await paymentOf(r.body.sale.id);
    expect(p.status).toBe("SUCCESSFUL");
    expect(p.failureReason).toMatch(/refund/i);
    expect((await prisma.sale.findUniqueOrThrow({ where: { id: r.body.sale.id } })).status).toBe("CANCELLED");
    expect(await prisma.auditLog.count({ where: { action: "PAYMENT_RECEIVED_FOR_CANCELLED_SALE", entityId: String(r.body.sale.id) } })).toBe(1);
  });

  it("does not count pending sales as revenue", async () => {
    const before = (await s1.get("/api/sales/summary")).body.count;
    const r = await card(s1, [{ productId: GAMMA, quantity: 1 }]);
    expect((await s1.get("/api/sales/summary")).body.count).toBe(before);
    await resolve((await paymentOf(r.body.sale.id)).reference!, "failed");
  });
});

describe("receipts and SMS", () => {
  it("builds a receipt for the owner and the Manager only, as JSON and PDF", async () => {
    const sale = await sell(s1, { items: [{ productId: GAMMA, quantity: 2 }], payment: { method: "CASH", amountTendered: "50.00" } });
    const id = sale.body.sale.id;
    const rc = await s1.get(`/api/sales/${id}/receipt`);
    expect(rc.body.receipt).toMatchObject({ companyName: "KPORGAS ENTERPRISE", branchName: "TP Branch A", sellerName: "P Seller 1", total: "40.00" });
    expect(rc.body.receipt.items[0]).toMatchObject({ name: "ZZP Gamma", quantity: 2, unitPrice: "20.00", lineTotal: "40.00" });
    expect(rc.body.receipt.payments[0]).toMatchObject({ label: "Cash", tendered: "50.00", change: "10.00" });
    const pdf = await s1.get(`/api/sales/${id}/receipt.pdf`).buffer().parse((res, cb) => {
      const chunks: Buffer[] = []; res.on("data", (c: Buffer) => chunks.push(c)); res.on("end", () => cb(null, Buffer.concat(chunks)));
    });
    expect(pdf.status).toBe(200);
    expect(pdf.headers["content-type"]).toContain("application/pdf");
    expect((pdf.body as Buffer).subarray(0, 4).toString()).toBe("%PDF");
    expect((await s2.get(`/api/sales/${id}/receipt`)).status).toBe(404);
    expect((await s3.get(`/api/sales/${id}/receipt.pdf`)).status).toBe(404);
    expect((await mgr.get(`/api/sales/${id}/receipt`)).status).toBe(200);
  });

  it("records the SMS as submitted, never as delivered, when the gateway only accepted it", async () => {
    const sale = await sell(s1, { items: [{ productId: GAMMA, quantity: 1 }], customerPhone: "0241112222" });
    expect(sale.status).toBe(201);
    const log = await until(() => prisma.smsLog.findFirst({ where: { saleId: sale.body.sale.id, purpose: "RECEIPT" } }));
    expect(log).not.toBeNull();
    expect(log!.status).toBe("SUBMITTED");
    expect(log!.content).toContain("TOTAL GHS 20.00");
  });

  it("an SMS failure does not reverse a completed sale", async () => {
    const before = await row(bA, GAMMA);
    const sale = await sell(s1, { items: [{ productId: GAMMA, quantity: 1 }], customerPhone: "0249999999" }); // mock gateway refuses this number
    expect(sale.status).toBe(201);
    const log = await until(async () => (await prisma.smsLog.findFirst({ where: { saleId: sale.body.sale.id, status: "FAILED" } })));
    expect(log?.error).toBeTruthy();
    expect((await prisma.sale.findUniqueOrThrow({ where: { id: sale.body.sale.id } })).status).toBe("COMPLETED");
    expect((await row(bA, GAMMA)).quantity).toBe(before.quantity - 1);
  });

  it("limits Seller resends but not the Manager's", async () => {
    const sale = await sell(s1, { items: [{ productId: GAMMA, quantity: 1 }], customerPhone: "0241112222" });
    const id = sale.body.sale.id;
    await until(() => prisma.smsLog.findFirst({ where: { saleId: id } }));
    expect((await s1.post(`/api/sales/${id}/receipt/sms`).set(H).send({})).status).toBe(200);
    expect((await s1.post(`/api/sales/${id}/receipt/sms`).set(H).send({})).status).toBe(200);
    expect((await s1.post(`/api/sales/${id}/receipt/sms`).set(H).send({})).status).toBe(429);
    expect((await mgr.post(`/api/sales/${id}/receipt/sms`).set(H).send({})).status).toBe(200);
    expect((await s2.post(`/api/sales/${id}/receipt/sms`).set(H).send({})).status).toBe(404);
  });

  it("lists SMS and payment logs for the Manager only", async () => {
    expect((await mgr.get("/api/sms-logs?purpose=RECEIPT")).body.logs.length).toBeGreaterThan(0);
    expect((await mgr.get("/api/payments?status=SUCCESSFUL")).body.payments.length).toBeGreaterThan(0);
    expect((await s1.get("/api/sms-logs")).status).toBe(403);
    expect((await s1.get("/api/payments")).status).toBe(403);
  });

  it("keeps the SMS plain ASCII and short for long baskets", () => {
    const text = buildReceiptSms({
      saleId: 1, companyName: "KPORGAS ENTERPRISE", branchName: "Branch 1", receiptNumber: "RC-BR1-000001", saleNumber: "BR1-000001", issuedAt: new Date("2026-12-07T10:30:00Z"),
      sellerName: "Ama", customerPhone: null, subtotal: "10.00", discountName: null, discountAmount: "0.00", taxName: null, taxRatePercent: null, taxMode: null, taxAmount: "0.00", total: "10.00",
      items: Array.from({ length: 7 }, (_, i) => ({ name: `Café ₵ item ${i}`, quantity: 1, unitPrice: "1.00", lineTotal: "1.00" })),
      payments: [{ method: "CASH", label: "Cash", amount: "10.00", tendered: "20.00", change: "10.00", reference: null }], sms: null,
    });
    expect(text).toMatch(/^[\x20-\x7E\n]+$/);
    expect(text).toContain("+3 more item(s)");
    expect(text).toContain("TOTAL GHS 10.00");
    expect(text.length).toBeLessThan(400);
  });
});

describe("other payment methods", () => {
  it("only accepts methods the Manager configured", async () => {
    const items = [{ productId: GAMMA, quantity: 1 }];
    expect((await sell(s1, { items, payment: { method: "OTHER", methodLabel: "Bank transfer" } })).status).toBe(400);
    expect((await s1.put("/api/settings/payment-methods").set(H).send({ other: ["Bank transfer"] })).status).toBe(403);
    expect((await mgr.put("/api/settings/payment-methods").set(H).send({ other: ["Bank transfer"] })).status).toBe(200);
    expect((await s1.get("/api/payment-methods")).body.other).toEqual(["Bank transfer"]);
    const ok = await sell(s1, { items, payment: { method: "OTHER", methodLabel: "bank TRANSFER", reference: "TRX-1" } });
    expect(ok.status).toBe(201);
    expect(ok.body.sale.payments[0]).toMatchObject({ method: "OTHER", methodLabel: "Bank transfer", status: "SUCCESSFUL" });
  });
});
