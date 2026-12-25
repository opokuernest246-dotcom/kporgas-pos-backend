import argon2 from "argon2";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/config/db.js";
import { app } from "../src/app.js";

const H = { "X-Requested-With": "XMLHttpRequest" };
const PW = "Test-Password-123!";
const MGR = "m-manager@test.local";
const SELLER_PW = "Seller-Password-123!";

let mgr: ReturnType<typeof request.agent>;
let b1 = 0, b2 = 0, b5 = 0, categoryId = 0, productId = 0, sellerId = 0;

async function agentFor(email: string, password: string) {
  const a = request.agent(app);
  const r = await a.post("/api/auth/login").set(H).send({ email, password });
  expect(r.status).toBe(200);
  return a;
}

beforeAll(async () => {
  await prisma.user.create({ data: { name: "M Manager", email: MGR, role: "MANAGER", passwordHash: await argon2.hash(PW, { type: argon2.argon2id }) } });
  b1 = (await prisma.branch.create({ data: { code: "TM1", name: "TM Branch 1" } })).id;
  b2 = (await prisma.branch.create({ data: { code: "TM2", name: "TM Branch 2" } })).id;
  mgr = await agentFor(MGR, PW);
});

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: { startsWith: "m-" } } });
  await prisma.product.deleteMany({ where: { name: { startsWith: "ZZT " } } });
  await prisma.category.deleteMany({ where: { name: { startsWith: "ZZT " } } });
  await prisma.branch.deleteMany({ where: { code: { in: ["TM1", "TM2", "TM5"] } } });
  await prisma.$disconnect();
});

describe("branches and sellers", () => {
  it("lets the Manager add Branch 5 through the API (no code change)", async () => {
    const r = await mgr.post("/api/branches").set(H).send({ code: "tm5", name: "TM Branch 5" });
    expect(r.status).toBe(201);
    expect(r.body.branch.code).toBe("TM5");
    b5 = r.body.branch.id;
    expect((await mgr.post("/api/branches").set(H).send({ code: "TM5", name: "Dup" })).status).toBe(409);
  });

  it("creates a seller assigned to exactly one branch and keeps history on reassignment", async () => {
    const c = await mgr.post("/api/users").set(H).send({ role: "SELLER", name: "M Seller", email: "m-seller@test.local", password: SELLER_PW, branchId: b1 });
    expect(c.status).toBe(201);
    expect(JSON.stringify(c.body)).not.toMatch(/passwordHash/);
    sellerId = c.body.user.id;

    const r = await mgr.post(`/api/users/${sellerId}/assign-branch`).set(H).send({ branchId: b2 });
    expect(r.status).toBe(200);
    expect(r.body.user.branchId).toBe(b2);
    const rows = await prisma.branchAssignment.findMany({ where: { userId: sellerId }, orderBy: { id: "asc" } });
    expect(rows).toHaveLength(2);
    expect(rows[0]!.endedAt).not.toBeNull();
    expect(rows[1]!.endedAt).toBeNull();
    expect((await mgr.post(`/api/users/${sellerId}/assign-branch`).set(H).send({ branchId: b2 })).status).toBe(409);
  });

  it("refuses to deactivate a branch that still has active sellers", async () => {
    expect((await mgr.patch(`/api/branches/${b2}`).set(H).send({ isActive: false })).status).toBe(409);
  });

  it("rejects seller creation by a Seller and weak passwords", async () => {
    const s = await agentFor("m-seller@test.local", SELLER_PW);
    const r = await s.post("/api/users").set(H).send({ role: "SELLER", name: "X Y", email: "m-x@test.local", password: SELLER_PW, branchId: b1 });
    expect(r.status).toBe(403);
    expect((await s.post("/api/branches").set(H).send({ code: "ZZ", name: "ZZ" })).status).toBe(403);
    const weak = await mgr.post("/api/users").set(H).send({ role: "SELLER", name: "Weak One", email: "m-weak@test.local", password: "short", branchId: b1 });
    expect(weak.status).toBe(400);
  });

  it("signs a seller out when deactivated", async () => {
    const s = await agentFor("m-seller@test.local", SELLER_PW);
    expect((await mgr.patch(`/api/users/${sellerId}`).set(H).send({ isActive: false })).status).toBe(200);
    expect((await s.get("/api/auth/me")).status).toBe(401);
    await mgr.patch(`/api/users/${sellerId}`).set(H).send({ isActive: true });
  });
});

describe("categories, products and centralized pricing", () => {
  it("registers a category and a product once", async () => {
    const c = await mgr.post("/api/categories").set(H).send({ name: "ZZT Category" });
    expect(c.status).toBe(201);
    categoryId = c.body.category.id;
    const p = await mgr.post("/api/products").set(H).send({ name: "ZZT Widget", categoryId, costPrice: "8.00", sellingPrice: 12.5, minStockLevel: 5 });
    expect(p.status).toBe(201);
    expect(p.body.product.sellingPrice).toBe("12.5");
    productId = p.body.product.id;
    // Registering a product must not create stock anywhere.
    expect(await prisma.branchInventory.count({ where: { productId } })).toBe(0);
  });

  it("finds products when search terms are entered in a different order", async () => {
    const p = await mgr.post("/api/products").set(H).send({
      name: "ZZT Short Extension",
      categoryId,
      costPrice: "8.00",
      sellingPrice: 12.5,
      minStockLevel: 5,
    });
    expect(p.status).toBe(201);

    const r = await mgr.get("/api/products?status=all&search=extension%20short");
    expect(r.status).toBe(200);
    expect(r.body.products.map((product: { name: string }) => product.name)).toContain("ZZT Short Extension");
  });

  it("rejects invalid money values", async () => {
    const r = await mgr.post("/api/products").set(H).send({ name: "ZZT Bad", categoryId, costPrice: "1.234", sellingPrice: "0" });
    expect(r.status).toBe(400);
  });

  it("makes the product searchable by Sellers and hides cost price", async () => {
    const s = await agentFor("m-seller@test.local", SELLER_PW);
    for (const search of ["zzt wid", "ZZT WID"]) {
      const r = await s.get(`/api/products?search=${encodeURIComponent(search)}`);
      expect(r.status).toBe(200);
      expect(r.body.products).toHaveLength(1);
      expect(r.body.products[0].sellingPrice).toBe("12.5");
      expect(r.body.products[0]).not.toHaveProperty("costPrice");
    }
  });

  it("forbids Sellers from changing prices", async () => {
    const s = await agentFor("m-seller@test.local", SELLER_PW);
    expect((await s.patch(`/api/products/${productId}`).set(H).send({ sellingPrice: "1.00" })).status).toBe(403);
  });

  it("applies a price change centrally and audits it", async () => {
    const r = await mgr.patch(`/api/products/${productId}`).set(H).send({ sellingPrice: "15.00" });
    expect(r.status).toBe(200);
    const s = await agentFor("m-seller@test.local", SELLER_PW);
    const seen = await s.get(`/api/products/${productId}`);
    expect(seen.body.product.sellingPrice).toBe("15");
    const log = await prisma.auditLog.findFirst({ where: { action: "PRODUCT_PRICE_CHANGED", entityId: String(productId) } });
    expect(log).not.toBeNull();
  });

  it("hides inactive products from Sellers", async () => {
    await mgr.patch(`/api/products/${productId}`).set(H).send({ isActive: false });
    const s = await agentFor("m-seller@test.local", SELLER_PW);
    expect((await s.get("/api/products?search=zzt wid")).body.products).toHaveLength(0);
    await mgr.patch(`/api/products/${productId}`).set(H).send({ isActive: true });
  });
});
