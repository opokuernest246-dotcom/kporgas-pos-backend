import argon2 from "argon2";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/config/db.js";
import { app } from "../src/app.js";

const H = { "X-Requested-With": "XMLHttpRequest" };
const PW = "Test-Password-123!";
type Agent = ReturnType<typeof request.agent>;
let mgr: Agent, s1: Agent, s2: Agent, s3: Agent;
let b1 = 0, b2 = 0, b3 = 0, P = 0;

async function agentFor(email: string) {
  const a = request.agent(app);
  expect((await a.post("/api/auth/login").set(H).send({ email, password: PW })).status).toBe(200);
  return a;
}
const inv = (b: number) => prisma.branchInventory.findUnique({ where: { branchId_productId: { branchId: b, productId: P } } });
const create = (qty: number, from = b1, to = b2) => mgr.post("/api/transfers").set(H).send({ fromBranchId: from, toBranchId: to, reason: "Restock", items: [{ productId: P, quantity: qty }] });
const act = (id: number, what: string, body: object = {}, a: Agent = mgr) => a.post(`/api/transfers/${id}/${what}`).set(H).send(body);

beforeAll(async () => {
  const hash = await argon2.hash(PW, { type: argon2.argon2id });
  b1 = (await prisma.branch.create({ data: { code: "TX1", name: "TX Sender" } })).id;
  b2 = (await prisma.branch.create({ data: { code: "TX2", name: "TX Receiver" } })).id;
  b3 = (await prisma.branch.create({ data: { code: "TX3", name: "TX Other" } })).id;
  await prisma.user.createMany({ data: [
    { name: "X Manager", email: "x-manager@test.local", passwordHash: hash, role: "MANAGER" },
    { name: "X Seller 1", email: "x-seller1@test.local", passwordHash: hash, role: "SELLER", branchId: b1 },
    { name: "X Seller 2", email: "x-seller2@test.local", passwordHash: hash, role: "SELLER", branchId: b2 },
    { name: "X Seller 3", email: "x-seller3@test.local", passwordHash: hash, role: "SELLER", branchId: b3 },
  ]});
  const cat = await prisma.category.create({ data: { name: "ZZX Category" } });
  P = (await prisma.product.create({ data: { name: "ZZX Item", categoryId: cat.id, costPrice: "5.00", sellingPrice: "9.00" } })).id;
  mgr = await agentFor("x-manager@test.local"); s1 = await agentFor("x-seller1@test.local"); s2 = await agentFor("x-seller2@test.local"); s3 = await agentFor("x-seller3@test.local");
  await mgr.post("/api/inventory/add-stock").set(H).send({ branchId: b1, productId: P, quantity: 100 });
});

afterAll(async () => {
  await prisma.stockTransfer.deleteMany({ where: { OR: [{ fromBranchId: { in: [b1, b2, b3] } }, { toBranchId: { in: [b1, b2, b3] } }] } });
  await prisma.stockMovement.deleteMany({ where: { product: { name: { startsWith: "ZZX " } } } });
  await prisma.branchInventory.deleteMany({ where: { product: { name: { startsWith: "ZZX " } } } });
  await prisma.product.deleteMany({ where: { name: { startsWith: "ZZX " } } });
  await prisma.category.deleteMany({ where: { name: { startsWith: "ZZX " } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: "x-" } } });
  await prisma.branch.deleteMany({ where: { code: { in: ["TX1", "TX2", "TX3"] } } });
  await prisma.$disconnect();
});

describe("transfer workflow and stock rules", () => {
  let id = 0, itemId = 0;

  it("a request changes no stock, rejects same-branch and over-asking, and is Manager-only", async () => {
    expect((await create(10, b1, b1)).status).toBe(400);
    expect((await create(500)).status).toBe(409);
    expect((await s1.post("/api/transfers").set(H).send({ fromBranchId: b1, toBranchId: b2, reason: "x y z", items: [{ productId: P, quantity: 1 }] })).status).toBe(403);
    const r = await create(30);
    expect(r.status).toBe(201);
    id = r.body.transfer.id; itemId = r.body.transfer.items[0].id;
    expect(r.body.transfer).toMatchObject({ status: "PENDING_APPROVAL", reference: expect.stringMatching(/^TR-\d{6}$/) });
    expect(await inv(b1)).toMatchObject({ quantity: 100, reservedQty: 0 });
    expect(await inv(b2)).toBeNull();
  });

  it("approval reserves stock at the sender; dispatch deducts it and puts it in transit", async () => {
    expect((await act(id, "approve", {}, s1)).status).toBe(403);
    expect((await act(id, "approve")).status).toBe(200);
    expect(await inv(b1)).toMatchObject({ quantity: 100, reservedQty: 30 });
    expect((await act(id, "dispatch")).body.transfer.status).toBe("IN_TRANSIT");
    expect(await inv(b1)).toMatchObject({ quantity: 70, reservedQty: 0 });
    expect(await inv(b2)).toBeNull(); // receiver gets nothing until receipt is confirmed
    expect((await act(id, "dispatch")).status).toBe(409); // no duplicate dispatch
    expect(await prisma.stockMovement.findFirst({ where: { branchId: b1, productId: P, type: "TRANSFER_DISPATCHED" } })).toMatchObject({ quantityChange: -30, referenceType: "transfer" });
    const sum = (await mgr.get("/api/inventory/summary")).body.total;
    expect(sum.inTransitUnits).toBeGreaterThanOrEqual(30);
    expect(sum.companyUnits).toBe(sum.units + sum.damaged + sum.inTransitUnits); // transit counted once
  });

  it("partial receipt adds only what arrived and keeps the rest in transit", async () => {
    expect((await act(id, "receive", { items: [{ itemId, quantity: 5 }] }, s1)).status).toBe(404); // sending branch seller cannot receive
    expect((await act(id, "receive", { items: [{ itemId, quantity: 5 }] }, s3)).status).toBe(404);
    const r = await act(id, "receive", { items: [{ itemId, quantity: 25 }], notes: "5 boxes missing" }, s2);
    expect(r.status).toBe(200);
    expect(r.body.transfer).toMatchObject({ status: "PARTIALLY_RECEIVED" });
    expect(r.body.transfer.items[0]).toMatchObject({ receivedQty: 25, outstandingQty: 5 });
    expect((await inv(b2))!.quantity).toBe(25);
    expect((await act(id, "receive", { items: [{ itemId, quantity: 6 }] }, s2)).status).toBe(409); // more than outstanding
    expect((await mgr.get("/api/transfers/summary")).body.stockInTransitUnits).toBeGreaterThanOrEqual(5);
  });

  it("two simultaneous receipts cannot over-receive", async () => {
    const [a, b] = await Promise.all([act(id, "receive", { items: [{ itemId, quantity: 5 }] }, s2), act(id, "receive", { items: [{ itemId, quantity: 5 }] })]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect((await inv(b2))!.quantity).toBe(30);
    expect((await prisma.stockTransfer.findUniqueOrThrow({ where: { id } })).status).toBe("RECEIVED");
  });

  it("a discrepancy writes off the missing units, needs notes, and adds no stock", async () => {
    const t = await create(10); const tid = t.body.transfer.id, iid = t.body.transfer.items[0].id;
    await act(tid, "approve"); await act(tid, "dispatch");
    await act(tid, "receive", { items: [{ itemId: iid, quantity: 7 }] }, s2);
    const before = (await inv(b2))!.quantity;
    expect((await act(tid, "discrepancy", { items: [{ itemId: iid, quantity: 3 }] })).status).toBe(400);
    const d = await act(tid, "discrepancy", { items: [{ itemId: iid, quantity: 3 }], notes: "Lost on the road" });
    expect(d.status).toBe(200);
    expect(d.body.transfer).toMatchObject({ status: "DISCREPANCY_REPORTED" });
    expect(d.body.transfer.items[0]).toMatchObject({ writtenOffQty: 3, outstandingQty: 0 });
    expect(d.body.transfer.discrepancyNotes).toContain("Lost on the road");
    expect((await inv(b2))!.quantity).toBe(before);
    expect((await mgr.get("/api/transfers/summary")).body.discrepancies).toBeGreaterThanOrEqual(1);
  });

  it("reject and cancel release reservations", async () => {
    const a = await create(8); await act(a.body.transfer.id, "approve");
    expect((await inv(b1))!.reservedQty).toBe(8);
    expect((await act(a.body.transfer.id, "cancel", { reason: "No longer needed" })).body.transfer.status).toBe("CANCELLED");
    expect((await inv(b1))!.reservedQty).toBe(0);
    const r = await create(4);
    expect((await act(r.body.transfer.id, "reject", { reason: "Not now" })).body.transfer.status).toBe("REJECTED");
    expect((await act(r.body.transfer.id, "dispatch")).status).toBe(409);
  });

  it("Sellers see only transfers coming to their own branch", async () => {
    expect((await s2.get("/api/transfers")).body.transfers.every((t: { toBranch: { id: number } }) => t.toBranch.id === b2)).toBe(true);
    expect((await s1.get("/api/transfers")).body.transfers).toEqual([]);
    expect((await s3.get(`/api/transfers/${id}`)).status).toBe(404);
    expect((await s2.get(`/api/transfers/${id}`)).status).toBe(200);
  });
});
