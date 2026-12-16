import argon2 from "argon2";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/config/db.js";
import { app } from "../src/app.js";

const H = { "X-Requested-With": "XMLHttpRequest" };
const PW = "Test-Password-123!";
let seller: ReturnType<typeof request.agent>;
let manager: ReturnType<typeof request.agent>;

// Every Manager-only endpoint must refuse a Seller (403) and an anonymous caller (401), on the server.
const MANAGER_GET = [
  "/api/manager/overview", "/api/users", "/api/inventory/summary", "/api/inventory/matrix", "/api/inventory/movements", "/api/purchases",
  "/api/expenses", "/api/expenses/export", "/api/capital-tracking", "/api/reports/company", "/api/reports/company/export", "/api/reports/dashboard",
  "/api/reports/daily?branchId=1", "/api/reports/daily/closings", "/api/reports/daily-sales/weekly", "/api/reports/daily-sales/period", "/api/reports/stock-audit", "/api/reports/stock-audit/export",
  "/api/transfers/summary", "/api/settings/tax",
];
const MANAGER_POST = [
  "/api/branches", "/api/users", "/api/categories", "/api/products", "/api/discount-rules", "/api/purchases", "/api/purchases/1/receive",
  "/api/inventory/add-stock", "/api/inventory/manual-sales", "/api/inventory/adjust", "/api/transfers", "/api/transfers/1/approve", "/api/transfers/1/reject", "/api/transfers/1/dispatch",
  "/api/transfers/1/discrepancy", "/api/expenses", "/api/expenses/1/void", "/api/capital-tracking", "/api/returns/1/approve", "/api/returns/1/reject",
  "/api/reports/daily/close", "/api/reports/daily/reopen", "/api/reports/daily/sales",
];
const MANAGER_PUT = ["/api/settings/tax"];

beforeAll(async () => {
  const b = await prisma.branch.create({ data: { code: "TZ1", name: "TZ Branch" } });
  const passwordHash = await argon2.hash(PW, { type: argon2.argon2id });
  await prisma.user.createMany({ data: [
    { name: "Z Seller", email: "z-seller@test.local", role: "SELLER", branchId: b.id, passwordHash },
    { name: "Z Manager", email: "z-manager@test.local", role: "MANAGER", passwordHash },
  ] });
  seller = request.agent(app);
  expect((await seller.post("/api/auth/login").set(H).send({ email: "z-seller@test.local", password: PW })).status).toBe(200);
  manager = request.agent(app);
  expect((await manager.post("/api/auth/login").set(H).send({ email: "z-manager@test.local", password: PW })).status).toBe(200);
});
afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: { startsWith: "z-" } } });
  await prisma.branch.deleteMany({ where: { code: "TZ1" } });
  await prisma.$disconnect();
});

describe("server-side permissions", () => {
  it.each(MANAGER_GET)("GET %s is Manager-only", async url => {
    expect((await request(app).get(url)).status).toBe(401);
    expect((await seller.get(url)).status).toBe(403);
  });
  it.each(MANAGER_POST)("POST %s is Manager-only", async url => {
    expect((await request(app).post(url).set(H).send({})).status).toBe(401);
    expect((await seller.post(url).set(H).send({})).status).toBe(403);
  });
  it.each(MANAGER_PUT)("PUT %s is Manager-only", async url => {
    expect((await seller.put(url).set(H).send({})).status).toBe(403);
  });
  it("state-changing calls without the custom header are refused", async () => {
    expect((await seller.post("/api/sales").send({})).status).toBe(403);
  });
  it("SMS and provider payment APIs are no longer mounted", async () => {
    for (const path of ["/api/payments", "/api/sms-logs", "/api/payment-methods"]) {
      expect((await seller.get(path)).status).toBe(404);
    }
    expect((await manager.get("/api/settings/payment-methods")).status).toBe(404);
  });
});
