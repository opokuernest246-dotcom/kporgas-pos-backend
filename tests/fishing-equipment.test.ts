import argon2 from "argon2";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/config/db.js";
import { app } from "../src/app.js";

const H = { "X-Requested-With": "XMLHttpRequest" };
const EMAIL = "fishing-manager-test@test.local";
const PASSWORD = "Fishing-Password-123!";
let agent: ReturnType<typeof request.agent>;
let productId = 0;

const pastDate = () => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() - 2);
  return date.toISOString().slice(0, 10);
};
const futureDate = () => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + 2);
  return date.toISOString().slice(0, 10);
};
const today = () => new Date().toISOString().slice(0, 10);

beforeAll(async () => {
  await prisma.user.create({ data: { name: "Fishing Test Manager", email: EMAIL, role: "MANAGER", passwordHash: await argon2.hash(PASSWORD, { type: argon2.argon2id }) } });
  agent = request.agent(app);
  const login = await agent.post("/api/auth/login").set(H).send({ email: EMAIL, password: PASSWORD });
  expect(login.status).toBe(200);
});

afterAll(async () => {
  await prisma.fishingEquipmentActivity.deleteMany({ where: { product: { name: { startsWith: "ZZ-FISH-" } } } });
  await prisma.fishingEquipmentProduct.deleteMany({ where: { name: { startsWith: "ZZ-FISH-" } } });
  await prisma.user.deleteMany({ where: { email: EMAIL } });
  await prisma.$disconnect();
});

describe("Fishing Equipment", () => {
  it("registers a product once and prevents duplicate names", async () => {
    const first = await agent.post("/api/fishing-equipment/products").set(H).send({ name: "ZZ-FISH-Net", unitPrice: "25.50" });
    expect(first.status).toBe(201);
    productId = first.body.product.id;

    const duplicate = await agent.post("/api/fishing-equipment/products").set(H).send({ name: "zz-fish-net", unitPrice: "30.00" });
    expect(duplicate.status).toBe(409);
  });

  it("records yesterday and today, but rejects future dates", async () => {
    const historical = await agent.post("/api/fishing-equipment/activities").set(H).send({
      productId, activityDate: pastDate(), quantitySold: 4, messagesReceived: 18, actualSalesAmount: "80.00",
    });
    expect(historical.status).toBe(201);
    expect(historical.body.activity.productAmount).toBe("102.00");

    const current = await agent.post("/api/fishing-equipment/activities").set(H).send({
      productId, activityDate: today(), quantitySold: 2, messagesReceived: 7, actualSalesAmount: "40.00",
    });
    expect(current.status).toBe(201);

    const future = await agent.post("/api/fishing-equipment/activities").set(H).send({
      productId, activityDate: futureDate(), quantitySold: 1, messagesReceived: 1, actualSalesAmount: "25.50",
    });
    expect(future.status).toBe(400);
  });

  it("calculates range totals while keeping messages separate from sales", async () => {
    const report = await agent.get(`/api/fishing-equipment/report?from=${pastDate()}&to=${today()}`);
    expect(report.status).toBe(200);
    expect(report.body.totals.quantitySold).toBe(6);
    expect(report.body.totals.messagesReceived).toBe(25);
    expect(report.body.totals.actualSalesAmount).toBe("120.00");
    expect(report.body.totals.recordCount).toBe(2);
    expect(report.body.totals.totalProductValue).toBe("153.00");
  });

  it("rejects future and invalid report ranges", async () => {
    expect((await agent.get(`/api/fishing-equipment/report?from=${futureDate()}&to=${futureDate()}`)).status).toBe(400);
    expect((await agent.get(`/api/fishing-equipment/report?from=${today()}&to=${pastDate()}`)).status).toBe(400);
  });
});
