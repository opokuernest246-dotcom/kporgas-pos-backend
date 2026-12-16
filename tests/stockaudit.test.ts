import argon2 from "argon2";
import ExcelJS from "exceljs";
import { randomUUID } from "node:crypto";
import request from "supertest";
import type { Response as SupertestResponse } from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/config/db.js";
import { app } from "../src/app.js";

const H = { "X-Requested-With": "XMLHttpRequest" };
const PW = "Test-Password-123!";
const suffix = randomUUID().slice(0, 8);
const today = new Date().toISOString().slice(0, 10);
const branchCode = `SA${suffix}`;
const branchName = `SA Branch ${suffix}`;
const categoryName = `SA Category ${suffix}`;
const productName = `SA Product ${suffix}`;
const secondProductName = `${productName} extra`;
const managerEmail = `sa-manager-${suffix}@test.local`;
const sellerEmail = `sa-seller-${suffix}@test.local`;
let branchId = 0, productId = 0, secondProductId = 0, categoryId = 0, saleId = 0, transferId = 0, purchaseId = 0;
let manager: ReturnType<typeof request.agent>, seller: ReturnType<typeof request.agent>;
const bin = (res: SupertestResponse, cb: (error: Error | null, body: Buffer) => void) => {
  const chunks: Buffer[] = [];
  res.on("data", (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
  res.on("end", () => cb(null, Buffer.concat(chunks)));
};

async function login(email: string) {
  const agent = request.agent(app);
  expect((await agent.post("/api/auth/login").set(H).send({ email, password: PW })).status).toBe(200);
  return agent;
}

beforeAll(async () => {
  const passwordHash = await argon2.hash(PW, { type: argon2.argon2id });
  branchId = (await prisma.branch.create({ data: { code: branchCode, name: branchName } })).id;
  await prisma.user.createMany({ data: [
    { name: "Stock Audit Manager", email: managerEmail, passwordHash, role: "MANAGER" },
    { name: "Stock Audit Seller", email: sellerEmail, passwordHash, role: "SELLER", branchId },
  ] });
  const category = await prisma.category.create({ data: { name: categoryName } });
  categoryId = category.id;
  productId = (await prisma.product.create({
    data: { name: productName, categoryId: category.id, costPrice: "6.00", sellingPrice: "10.00" },
  })).id;
  secondProductId = (await prisma.product.create({
    data: { name: secondProductName, categoryId: category.id, costPrice: "8.00", sellingPrice: "12.00" },
  })).id;
  manager = await login(managerEmail);
  seller = await login(sellerEmail);

  expect((await manager.post("/api/inventory/add-stock").set(H).send({ branchId, productId, quantity: 20 })).status).toBe(201);
  expect((await manager.post("/api/inventory/add-stock").set(H).send({ branchId, productId: secondProductId, quantity: 2 })).status).toBe(201);
  const purchase = await manager.post("/api/purchases").set(H).send({
    branchId, purchaseDate: today,
    items: [{ productId, quantity: 10, unitCost: "6.00" }],
  });
  expect(purchase.status).toBe(201);
  purchaseId = purchase.body.purchase.id;
  expect((await manager.post(`/api/purchases/${purchaseId}/receive`).set(H).send({
    items: [{ itemId: purchase.body.purchase.items[0].id, quantity: 10 }],
  })).status).toBe(200);

  const sale = await seller.post("/api/sales").set(H).send({
    clientRequestId: randomUUID(), items: [{ productId, quantity: 4 }], payment: { method: "CASH", amountTendered: "40" },
  });
  expect(sale.status).toBe(201);
  saleId = sale.body.sale.id;
  expect((await manager.post("/api/inventory/adjust").set(H).send({
    branchId, productId, newQuantity: 25, reason: "Stock audit test adjustment",
  })).status).toBe(200);

  const transfer = await manager.post("/api/transfers").set(H).send({
    fromBranchId: branchId,
    toBranchId: (await prisma.branch.create({ data: { code: `SB${suffix}`, name: `SB Branch ${suffix}` } })).id,
    reason: "Stock audit test", items: [{ productId, quantity: 5 }],
  });
  expect(transfer.status).toBe(201);
  transferId = transfer.body.transfer.id;
  expect((await manager.post(`/api/transfers/${transferId}/approve`).set(H).send({})).status).toBe(200);
  expect((await manager.post(`/api/transfers/${transferId}/dispatch`).set(H).send({})).status).toBe(200);

  const saleRecord = await prisma.sale.findUniqueOrThrow({ where: { id: saleId }, include: { items: true } });
  const saleItem = saleRecord.items[0];
  if (!saleItem) throw new Error("Stock audit test sale has no item.");
  const ret = await seller.post("/api/returns").set(H).send({
    saleId, reason: "Stock audit test return", items: [{ saleItemId: saleItem.id, quantity: 1 }],
  });
  expect(ret.status).toBe(201);
  expect((await manager.post(`/api/returns/${ret.body.return.id}/approve`).set(H).send({ refundMethod: "CASH" })).status).toBe(200);
});

afterAll(async () => {
  if (saleId) {
    await prisma.refund.deleteMany({ where: { saleId } });
    await prisma.saleReturn.deleteMany({ where: { saleId } });
    await prisma.sale.deleteMany({ where: { id: saleId } });
  }
  if (transferId) await prisma.stockTransfer.deleteMany({ where: { id: transferId } });
  if (purchaseId) await prisma.purchase.deleteMany({ where: { id: purchaseId } });
  const productIds = [productId, secondProductId].filter(Boolean);
  if (productIds.length) {
    await prisma.stockMovement.deleteMany({ where: { productId: { in: productIds } } });
    await prisma.branchInventory.deleteMany({ where: { productId: { in: productIds } } });
  }
  if (productId) {
    await prisma.product.deleteMany({ where: { id: productId } });
  }
  if (secondProductId) await prisma.product.deleteMany({ where: { id: secondProductId } });
  await prisma.category.deleteMany({ where: { name: categoryName } });
  await prisma.user.deleteMany({ where: { email: { in: [managerEmail, sellerEmail] } } });
  await prisma.branch.deleteMany({ where: { code: { in: [branchCode, `SB${suffix}`] } } });
  await prisma.$disconnect();
});

describe("stock audit", () => {
  it("reconciles stock, searches case-insensitively, paginates, exports and stays read-only", async () => {
    const productIds = [productId, secondProductId];
    const inventoryBefore = await prisma.branchInventory.findMany({
      where: { productId: { in: productIds } },
      orderBy: [{ productId: "asc" }, { branchId: "asc" }],
      select: { id: true, branchId: true, productId: true, quantity: true, reservedQty: true, damagedQty: true, updatedAt: true },
    });
    const movementsBefore = await prisma.stockMovement.findMany({
      where: { productId: { in: productIds } }, orderBy: { id: "asc" },
      select: {
        id: true, branchId: true, productId: true, type: true, quantityChange: true, balanceAfter: true,
        referenceType: true, referenceId: true, createdById: true, createdAt: true,
      },
    });
    const filters = `from=${today}&to=${today}&branchId=${branchId}&categoryId=${categoryId}`;
    const response = await manager.get(`/api/reports/stock-audit?${filters}&search=${encodeURIComponent(productName.toLowerCase())}`);
    expect(response.status).toBe(200);
    const row = response.body.rows.find((item: { productId: number }) => item.productId === productId);
    expect(row).toMatchObject({
      opening: 0, purchaseReceived: 10, fromOtherBranches: 0, otherAdditions: 20, sellableReturns: 1,
      sold: 4, transferredOut: 5, otherDeductions: 1, closing: 21, leftNow: 21, matchesLive: true,
    });
    expect(response.body.productTotals[0]).toMatchObject({ received: 11, sold: 4, transferredOut: 5, leftNow: 21 });
    expect((await prisma.branchInventory.findUniqueOrThrow({
      where: { branchId_productId: { branchId, productId } },
    })).quantity).toBe(row.leftNow);

    const upper = await manager.get(`/api/reports/stock-audit?${filters}&search=${encodeURIComponent(productName.toUpperCase())}`);
    expect(upper.status).toBe(200);
    expect(upper.body.rows.some((item: { productId: number }) => item.productId === productId)).toBe(true);

    const pageOne = await manager.get(`/api/reports/stock-audit?${filters}&search=${encodeURIComponent(productName)}&page=1&pageSize=1`);
    const pageTwo = await manager.get(`/api/reports/stock-audit?${filters}&search=${encodeURIComponent(productName)}&page=2&pageSize=1`);
    expect(pageOne.body).toMatchObject({ total: 2, totalPages: 2, page: 1, pageSize: 1 });
    expect(pageTwo.body).toMatchObject({ total: 2, totalPages: 2, page: 2, pageSize: 1 });
    expect(pageOne.body.rows).toHaveLength(1);
    expect(pageTwo.body.rows).toHaveLength(1);
    expect(pageOne.body.rows[0].productId).not.toBe(pageTwo.body.rows[0].productId);

    const exportQuery = `${filters}&search=${encodeURIComponent(productName)}`;
    const xlsx = await manager.get(`/api/reports/stock-audit/export?${exportQuery}&format=xlsx`).buffer().parse(bin);
    expect(xlsx.status).toBe(200);
    expect(xlsx.headers["content-type"]).toContain("spreadsheetml");
    expect((xlsx.body as Buffer).subarray(0, 2).toString()).toBe("PK");
    const workbook = new ExcelJS.Workbook();
    const workbookBytes = xlsx.body as Buffer;
    const workbookData = new ArrayBuffer(workbookBytes.byteLength);
    new Uint8Array(workbookData).set(workbookBytes);
    await workbook.xlsx.load(workbookData);
    const detailSheet = workbook.getWorksheet("By branch and product");
    expect(detailSheet?.getRow(2).getCell(2).value).toBe(productName);
    expect(detailSheet?.getRow(2).getCell(14).value).toBe(21);
    expect(workbook.getWorksheet("Company by product")).toBeDefined();

    const pdf = await manager.get(`/api/reports/stock-audit/export?${exportQuery}&format=pdf`).buffer().parse(bin);
    expect(pdf.status).toBe(200);
    expect(pdf.headers["content-type"]).toContain("application/pdf");
    expect((pdf.body as Buffer).subarray(0, 4).toString()).toBe("%PDF");

    expect(await prisma.branchInventory.findMany({
      where: { productId: { in: productIds } },
      orderBy: [{ productId: "asc" }, { branchId: "asc" }],
      select: { id: true, branchId: true, productId: true, quantity: true, reservedQty: true, damagedQty: true, updatedAt: true },
    })).toEqual(inventoryBefore);
    expect(await prisma.stockMovement.findMany({
      where: { productId: { in: productIds } }, orderBy: { id: "asc" },
      select: {
        id: true, branchId: true, productId: true, type: true, quantityChange: true, balanceAfter: true,
        referenceType: true, referenceId: true, createdById: true, createdAt: true,
      },
    })).toEqual(movementsBefore);
  });

  it("records manual item sales at fixed prices, deducts branch stock and prevents duplicate submissions", async () => {
    const before = await prisma.branchInventory.findUnique({
      where: { branchId_productId: { branchId, productId } },
    });
    const salesBefore = await prisma.sale.count({ where: { branchId } });
    const requestId = randomUUID();
    const body = {
      branchId, requestId, items: [{ productId, quantity: 3 }, { productId: secondProductId, quantity: 2 }],
    };
    const response = await manager.post("/api/inventory/manual-sales").set(H).send(body);
    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      branchId, totalAmount: "54.00",
      items: [
        { productId, quantity: 3, unitPrice: "10.00", totalAmount: "30.00", quantityLeft: (before?.quantity ?? 0) - 3 },
        { productId: secondProductId, quantity: 2, unitPrice: "12.00", totalAmount: "24.00", quantityLeft: 0 },
      ],
    });
    const movements = await prisma.stockMovement.findMany({
      where: { referenceType: "manual-stock-sale", referenceId: requestId },
    });
    expect(movements).toHaveLength(2);
    expect(movements.every(movement => movement.type === "SALE" && movement.quantityChange < 0)).toBe(true);
    expect(await prisma.sale.count({ where: { branchId } })).toBe(salesBefore);

    const afterSale = await prisma.branchInventory.findUniqueOrThrow({
      where: { branchId_productId: { branchId, productId } },
    });
    const replay = await manager.post("/api/inventory/manual-sales").set(H).send(body);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(response.body);
    expect(await prisma.branchInventory.findUniqueOrThrow({
      where: { branchId_productId: { branchId, productId } },
    })).toMatchObject({ quantity: afterSale.quantity });

    const reusedId = await manager.post("/api/inventory/manual-sales").set(H).send({
      ...body, items: [{ productId, quantity: 1 }],
    });
    expect(reusedId.status).toBe(409);

    const invalidBatch = await manager.post("/api/inventory/manual-sales").set(H).send({
      branchId, requestId: randomUUID(), items: [{ productId, quantity: 1 }, { productId: secondProductId, quantity: 3 }],
    });
    expect(invalidBatch.status).toBe(409);
    expect(await prisma.branchInventory.findUniqueOrThrow({
      where: { branchId_productId: { branchId, productId } },
    })).toMatchObject({ quantity: afterSale.quantity });
    expect(await prisma.branchInventory.findUniqueOrThrow({
      where: { branchId_productId: { branchId, productId: secondProductId } },
    })).toMatchObject({ quantity: 0 });

    expect((await seller.post("/api/inventory/manual-sales").set(H).send({
      branchId, requestId: randomUUID(), items: [{ productId, quantity: 1 }],
    })).status).toBe(403);
  });
});
