import argon2 from "argon2";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/config/db.js";
import { app } from "../src/app.js";

const H = { "X-Requested-With": "XMLHttpRequest" };
const PW = "Test-Password-123!";
const emails = { manager: "t-manager@test.local", s1: "t-seller1@test.local", s2: "t-seller2@test.local", off: "t-off@test.local" };
let b1 = 0, b2 = 0;

async function loginAgent(email: string, password = PW) {
  const agent = request.agent(app);
  const res = await agent.post("/api/auth/login").set(H).send({ email, password });
  return { agent, res };
}

beforeAll(async () => {
  const hash = await argon2.hash(PW, { type: argon2.argon2id });
  b1 = (await prisma.branch.upsert({ where: { code: "TST1" }, update: {}, create: { code: "TST1", name: "Test Branch 1" } })).id;
  b2 = (await prisma.branch.upsert({ where: { code: "TST2" }, update: {}, create: { code: "TST2", name: "Test Branch 2" } })).id;
  await prisma.user.createMany({ data: [
    { name: "T Manager", email: emails.manager, passwordHash: hash, role: "MANAGER" },
    { name: "T Seller 1", email: emails.s1, passwordHash: hash, role: "SELLER", branchId: b1 },
    { name: "T Seller 2", email: emails.s2, passwordHash: hash, role: "SELLER", branchId: b2 },
    { name: "T Off", email: emails.off, passwordHash: hash, role: "SELLER", branchId: b1, isActive: false },
  ]});
});

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: { in: Object.values(emails) } } });
  await prisma.branch.deleteMany({ where: { code: { in: ["TST1", "TST2"] } } });
  await prisma.$disconnect();
});

describe("authentication", () => {
  it("rejects a wrong password", async () => {
    const { res } = await loginAgent(emails.manager, "wrong-password");
    expect(res.status).toBe(401);
  });
  it("rejects state-changing requests without the custom header", async () => {
    const res = await request(app).post("/api/auth/login").send({ email: emails.manager, password: PW });
    expect(res.status).toBe(403);
  });
  it("logs the Manager in with an HTTP-only cookie", async () => {
    const { res } = await loginAgent(emails.manager);
    expect(res.status).toBe(200);
    expect(res.body.user.role).toBe("MANAGER");
    expect(String(res.headers["set-cookie"])).toMatch(/HttpOnly/i);
    expect(JSON.stringify(res.body)).not.toMatch(/passwordHash/);
  });
  it("blocks deactivated users", async () => {
    const { res } = await loginAgent(emails.off);
    expect(res.status).toBe(403);
  });
  it("allows Managers to save a low-stock alert phone, but not Sellers", async () => {
    const manager = await loginAgent(emails.manager);
    const phone = "+233 24 123 4567";
    const updated = await manager.agent.patch("/api/auth/profile").set(H).send({ phone });
    expect(updated.status).toBe(200);
    expect(updated.body.user.phone).toBe(phone);
    expect((await manager.agent.get("/api/auth/me")).body.user.phone).toBe(phone);
    expect((await manager.agent.patch("/api/auth/profile").set(H).send({ phone: " " })).body.user.phone).toBeNull();

    const seller = await loginAgent(emails.s1);
    expect((await seller.agent.patch("/api/auth/profile").set(H).send({ phone })).status).toBe(403);
  });
  it("invalidates the session on logout", async () => {
    const { agent } = await loginAgent(emails.s1);
    expect((await agent.get("/api/auth/me")).status).toBe(200);
    expect((await agent.post("/api/auth/logout").set(H)).status).toBe(204);
    expect((await agent.get("/api/auth/me")).status).toBe(401);
  });
});

describe("authorization", () => {
  it("returns 401 for anonymous API access", async () => {
    expect((await request(app).get("/api/branches")).status).toBe(401);
  });
  it("lets the Manager see every branch", async () => {
    const { agent } = await loginAgent(emails.manager);
    const res = await agent.get("/api/branches");
    const ids = res.body.branches.map((b: { id: number }) => b.id);
    expect(ids).toEqual(expect.arrayContaining([b1, b2]));
    expect((await agent.get(`/api/branches/${b2}`)).status).toBe(200);
  });
  it("shows a Seller only their own branch", async () => {
    const { agent } = await loginAgent(emails.s1);
    const res = await agent.get("/api/branches");
    expect(res.body.branches.map((b: { id: number }) => b.id)).toEqual([b1]);
    expect((await agent.get(`/api/branches/${b1}`)).status).toBe(200);
  });
  it("forbids a Seller from another branch's record", async () => {
    const { agent } = await loginAgent(emails.s1);
    expect((await agent.get(`/api/branches/${b2}`)).status).toBe(403);
  });
  it("forbids Sellers from Manager endpoints", async () => {
    const { agent } = await loginAgent(emails.s1);
    expect((await agent.get("/api/manager/overview")).status).toBe(403);
    const m = await loginAgent(emails.manager);
    expect((await m.agent.get("/api/manager/overview")).status).toBe(200);
  });
  it("allows only Managers to read audit logs", async () => {
    const manager = await loginAgent(emails.manager);
    const res = await manager.agent.get("/api/audit-logs");
    expect(res.status).toBe(200);
    expect(res.body.logs.some((log: { action: string; actor: string }) => log.action === "LOGIN_SUCCESS" && log.actor === "T Manager")).toBe(true);

    const seller = await loginAgent(emails.s1);
    expect((await seller.agent.get("/api/audit-logs")).status).toBe(403);
  });
});
