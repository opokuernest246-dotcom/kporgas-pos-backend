import argon2 from "argon2";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/config/db.js";
import { app } from "../src/app.js";

const H = { "X-Requested-With": "XMLHttpRequest" };
const PW = "Test-Password-123!";
let mgr: ReturnType<typeof request.agent>, seller: ReturnType<typeof request.agent>;
let bA = 0, bB = 0, productId = 0;

async function agentFor(email: string) {
  const a = request.agent(app);
  expect((await a.post("/api/auth/login").set(H).send({ email, password: PW })).status).toBe(200);
  return a;
}
const stock = async (branchId: number) =>
  (await prisma.branchInventory.findUnique({ where: { branchId_productId: { branchId, productId } } }))?.quantity ?? null;

beforeAll(async () => {
  const hash = await argon2.hash(PW, { type: argon2.argon2id });
  bA = (await prisma.branch.create({ data: { code: "TI1", name: "TI Branch A" } })).id;
  bB = (await prisma.branch.create({ data: { code: "TI2", name: "TI Branch B" } })).id;
  await prisma.user.createMany({ data: [
    { name: "I Manager", email: "i-manager@test.local", passwordHash: hash, role: "MANAGER" },
    { name: "I Seller", email: "i-seller@test.local", passwordHash: hash, role: "SELLER", branchId: bA },
  ]});
  const cat = await prisma.category.create({ data: { name: "ZZI Category" } });
  productId = (await prisma.product.create({ data: { name: "ZZI Item", categoryId: cat.id, costPrice: "10.00", sellingPrice: "15.00", minStockLevel: 5 } })).id;
  mgr = await agentFor("i-manager@test.local");
  seller = await agentFor("i-seller@test.local");
});

afterAll(async () => {
  await prisma.stockMovement.deleteMany({ where: { product: { name: { startsWith: "ZZI " } } } });
  await prisma.branchInventory.deleteMany({ where: { product: { name: { startsWith: "ZZI " } } } });
  await prisma.purchase.deleteMany({ where: { branchId: { in: [bA, bB] } } });
  await prisma.product.deleteMany({ where: { name: { startsWith: "ZZI " } } });
  await prisma.category.deleteMany({ where: { name: { startsWith: "ZZI " } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: "i-" } } });
  await prisma.branch.deleteMany({ where: { code: { in: ["TI1", "TI2"] } } });
  await prisma.$disconnect();
});

describe("branch stock", () => {
  it("keeps stock separate per branch and logs initial stock", async () => {
    expect(await stock(bA)).toBeNull(); // product registered, no stock anywhere
    const r = await mgr.post("/api/inventory/add-stock").set(H).send({ branchId: bA, productId, quantity: 20 });
    expect(r.status).toBe(201);
    expect(await stock(bA)).toBe(20);
    expect(await stock(bB)).toBeNull();
    const m = await prisma.stockMovement.findFirst({ where: { branchId: bA, productId } });
    expect(m).toMatchObject({ type: "INITIAL_STOCK", quantityChange: 20, balanceAfter: 20 });
  });

  it("requires a reason for later additions and for every adjustment", async () => {
    expect((await mgr.post("/api/inventory/add-stock").set(H).send({ branchId: bA, productId, quantity: 5 })).status).toBe(400);
    expect((await mgr.post("/api/inventory/add-stock").set(H).send({ branchId: bA, productId, quantity: 5, reason: "Found in storeroom" })).status).toBe(201);
    expect(await stock(bA)).toBe(25);
    expect((await mgr.post("/api/inventory/adjust").set(H).send({ branchId: bA, productId, newQuantity: 22 })).status).toBe(400);
    expect((await mgr.post("/api/inventory/adjust").set(H).send({ branchId: bA, productId, newQuantity: -1, reason: "typo" })).status).toBe(400);
    const ok = await mgr.post("/api/inventory/adjust").set(H).send({ branchId: bA, productId, newQuantity: 22, reason: "Stock count" });
    expect(ok.status).toBe(200);
    expect(await stock(bA)).toBe(22);
    const m = await prisma.stockMovement.findFirst({ where: { branchId: bA, productId, type: "ADJUSTMENT" } });
    expect(m).toMatchObject({ quantityChange: -3, balanceAfter: 22 });
  });

  it("cannot adjust a branch that has no stock record", async () => {
    expect((await mgr.post("/api/inventory/adjust").set(H).send({ branchId: bB, productId, newQuantity: 3, reason: "Count" })).status).toBe(409);
  });

  it("will not drop stock below units reserved for transfers", async () => {
    await prisma.branchInventory.update({ where: { branchId_productId: { branchId: bA, productId } }, data: { reservedQty: 10 } });
    expect((await mgr.post("/api/inventory/adjust").set(H).send({ branchId: bA, productId, newQuantity: 8, reason: "Count" })).status).toBe(409);
    await prisma.branchInventory.update({ where: { branchId_productId: { branchId: bA, productId } }, data: { reservedQty: 0 } });
  });

  it("flags low and out-of-stock items", async () => {
    await mgr.post("/api/inventory/adjust").set(H).send({ branchId: bA, productId, newQuantity: 3, reason: "Count" });
    const low = await mgr.get(`/api/inventory?branchId=${bA}&status=low&search=ZZI`);
    expect(low.body.items.map((i: { productId: number }) => i.productId)).toContain(productId);
    await mgr.post("/api/inventory/adjust").set(H).send({ branchId: bA, productId, newQuantity: 0, reason: "Count" });
    const out = await mgr.get(`/api/inventory?branchId=${bA}&status=out&search=ZZI`);
    expect(out.body.items[0].state).toBe("OUT");
    await mgr.post("/api/inventory/adjust").set(H).send({ branchId: bA, productId, newQuantity: 22, reason: "Recount" });
  });

  it("shows Sellers only their branch, without cost data, and blocks writes", async () => {
    await mgr.post("/api/inventory/add-stock").set(H).send({ branchId: bB, productId, quantity: 7 });
    const r = await seller.get(`/api/inventory?branchId=${bB}&search=ZZI`); // branchId is ignored for sellers
    expect(r.status).toBe(200);
    expect(r.body.items).toHaveLength(1);
    expect(r.body.items[0].branchId).toBe(bA);
    expect(r.body.items[0].quantity).toBe(22);
    expect(r.body.items[0]).not.toHaveProperty("costPrice");
    expect((await seller.post("/api/inventory/add-stock").set(H).send({ branchId: bA, productId, quantity: 1, reason: "x" })).status).toBe(403);
    expect((await seller.get("/api/inventory/movements")).status).toBe(403);
    expect((await seller.get("/api/inventory/summary")).status).toBe(403);
  });

  it("reports valuation from current cost price", async () => {
    const r = await mgr.get("/api/inventory/summary");
    const a = r.body.branches.find((b: { branchId: number }) => b.branchId === bA);
    expect(a.units).toBe(22);
    expect(a.value).toBe("220.00");
  });

  it("combines branch quantities into one company product row", async () => {
    const r = await mgr.get("/api/inventory/company?search=ZZI%20Item");
    expect(r.status).toBe(200);
    expect(r.body.items).toHaveLength(1);
    expect(r.body.items[0]).toMatchObject({
      productId, quantity: 29, damagedQty: 0, stockValue: "290.00",
    });
    expect(r.body.items[0].branches).toEqual(expect.arrayContaining([
      expect.objectContaining({ branchId: bA, quantity: 22 }),
      expect.objectContaining({ branchId: bB, quantity: 7 }),
    ]));
    expect((await seller.get("/api/inventory/company")).status).toBe(403);
  });

  it("filters company stock by branch and dispatches stock from that branch", async () => {
    const filtered = await mgr.get(`/api/inventory/company?branchId=${bB}&search=ZZI%20Item`);
    expect(filtered.status).toBe(200);
    expect(filtered.body.items[0]).toMatchObject({
      productId, quantity: 29, branchQuantity: 7, branchReservedQty: 0,
    });

    const distributed = await mgr.post("/api/inventory/distribute").set(H).send({
      fromBranchId: bB, toBranchId: bA, productId, quantity: 3,
    });
    expect(distributed.status).toBe(201);
    expect(await stock(bB)).toBe(4);
    expect(await stock(bA)).toBe(25);
    expect(distributed.body.transfer.status).toBe("RECEIVED");
    const savedTransfer = await mgr.get(`/api/transfers/${distributed.body.transfer.id}`);
    expect(savedTransfer.body.transfer).toMatchObject({
      status: "RECEIVED", receivedBy: "I Manager", items: [expect.objectContaining({ dispatchedQty: 3, receivedQty: 3 })],
    });
    expect(await prisma.stockMovement.findFirst({
      where: { branchId: bA, productId, type: "TRANSFER_RECEIVED", referenceId: String(distributed.body.transfer.id) },
    })).toMatchObject({ quantityChange: 3 });
    const history = await mgr.get(`/api/inventory/distributions?productId=${productId}`);
    expect(history.body.distributions).toContainEqual(expect.objectContaining({
      transferId: distributed.body.transfer.id, fromBranchName: "TI Branch B", toBranchId: bA,
      quantity: 3, receivedQty: 3, status: "RECEIVED",
    }));
    expect((await mgr.post("/api/inventory/distribute").set(H).send({
      fromBranchId: bB, toBranchId: bA, productId, quantity: 5,
    })).status).toBe(409);
  });

  it("moves damaged units out of sellable stock and keeps them in company totals", async () => {
    const damaged = await mgr.post("/api/inventory/damaged").set(H).send({
      branchId: bB, productId, quantity: 2,
    });
    expect(damaged.status).toBe(200);
    expect(damaged.body).toMatchObject({ before: 4, after: 2 });
    const company = await mgr.get(`/api/inventory/company?search=ZZI%20Item`);
    expect(company.body.items[0]).toMatchObject({ quantity: 27, damagedQty: 2, stockValue: "270.00" });
    expect((await mgr.post("/api/inventory/damaged").set(H).send({
      branchId: bB, productId, quantity: 6,
    })).status).toBe(409);
  });
});

describe("purchases", () => {
  let purchaseId = 0, itemId = 0, secondProductId = 0;

  it("records multiple purchase items as received and adds all stock in one operation", async () => {
    const product = await prisma.product.findUniqueOrThrow({ where: { id: productId } });
    const secondProduct = await prisma.product.create({
      data: { name: "ZZI Second Item", categoryId: product.categoryId, costPrice: "12.00", sellingPrice: "20.00" },
    });
    secondProductId = secondProduct.id;
    const before = await stock(bB);
    const beforeSecond = await prisma.branchInventory.findUnique({
      where: { branchId_productId: { branchId: bB, productId: secondProductId } },
    });
    const r = await mgr.post("/api/purchases").set(H).send({
      branchId: bB, invoiceRef: "INV-ZZI-1", purchaseDate: "2026-12-01",
      items: [
        { productId, quantity: 10, unitCost: "15.00" },
        { productId: secondProductId, quantity: 2, unitCost: "20.00" },
      ],
    });
    expect(r.status).toBe(201);
    expect(r.body.purchase.status).toBe("RECEIVED");
    expect(r.body.purchase.totalCost).toBe("190.00");
    purchaseId = r.body.purchase.id; itemId = r.body.purchase.items[0].id;
    expect(r.body.purchase.items).toHaveLength(2);
    expect(r.body.purchase.items.map((item: { quantityReceived: number }) => item.quantityReceived)).toEqual([10, 2]);
    expect(await stock(bB)).toBe(before! + 10);
    const afterSecond = await prisma.branchInventory.findUnique({
      where: { branchId_productId: { branchId: bB, productId: secondProductId } },
    });
    expect(afterSecond?.quantity ?? 0).toBe((beforeSecond?.quantity ?? 0) + 2);
  });

  it("does not allow received stock to be added a second time", async () => {
    const before = (await stock(bB))!;
    expect((await mgr.post(`/api/purchases/${purchaseId}/receive`).set(H).send({ items: [{ itemId, quantity: 1 }] })).status).toBe(409);
    expect(await stock(bB)).toBe(before);
    expect((await mgr.post(`/api/purchases/${purchaseId}/cancel`).set(H)).status).toBe(409);
    const m = await prisma.stockMovement.findFirst({ where: { branchId: bB, productId, type: "PURCHASE_RECEIVED" } });
    expect(m).toMatchObject({ quantityChange: 10, referenceType: "purchase", referenceId: String(purchaseId) });
  });

  it("lists received arrivals and prevents distributing more than remains", async () => {
    const arrivals = await mgr.get("/api/purchases/new-arrivals");
    expect(arrivals.status).toBe(200);
    expect(arrivals.body.arrivals).toContainEqual(expect.objectContaining({
      purchaseId, purchaseItemId: itemId, quantityReceived: 10, allocatedQty: 0, remainingQty: 10,
    }));
    expect((await mgr.get(`/api/inventory/distributions?productId=${productId}`)).body.distributions).toHaveLength(0);

    const distributed = await mgr.post(`/api/purchases/${purchaseId}/distribute`).set(H).send({
      purchaseItemId: itemId, toBranchId: bA, quantity: 3,
    });
    expect(distributed.status).toBe(201);
    expect(distributed.body.transfer).toHaveProperty("id");
    const history = await mgr.get(`/api/inventory/distributions?productId=${productId}`);
    expect(history.status).toBe(200);
    expect(history.body.distributions).toContainEqual(expect.objectContaining({
      transferId: distributed.body.transfer.id, fromBranchName: "TI Branch B", toBranchId: bA,
      toBranchName: "TI Branch A", productId, quantity: 3, receivedQty: 0,
    }));

    const overLimit = await mgr.post(`/api/purchases/${purchaseId}/distribute`).set(H).send({
      purchaseItemId: itemId, toBranchId: bA, quantity: 8,
    });
    expect(overLimit.status).toBe(409);
    expect(overLimit.body.message).toMatch(/Only 7 unit/);

    const remaining = await mgr.get("/api/purchases/new-arrivals");
    expect(remaining.body.arrivals).toContainEqual(expect.objectContaining({
      purchaseId, purchaseItemId: itemId, allocatedQty: 3, remainingQty: 7,
    }));
  });

  it("edits a saved purchase and blocks reducing stock below distributed quantities", async () => {
    const before = (await stock(bB))!;
    const edited = await mgr.put(`/api/purchases/${purchaseId}`).set(H).send({
      invoiceRef: "INV-ZZI-EDIT", purchaseDate: "2026-12-02",
      items: [{ itemId, productId, quantity: 12 }],
    });
    expect(edited.status).toBe(200);
    expect(edited.body.purchase.items[0]).toMatchObject({ quantityOrdered: 12, quantityReceived: 12 });
    expect(await stock(bB)).toBe(before + 2);

    const blocked = await mgr.put(`/api/purchases/${purchaseId}`).set(H).send({
      invoiceRef: "INV-ZZI-EDIT", purchaseDate: "2026-12-02",
      items: [{ itemId, productId, quantity: 2 }],
    });
    expect(blocked.status).toBe(409);
    expect(await stock(bB)).toBe(before + 2);
  });
});
