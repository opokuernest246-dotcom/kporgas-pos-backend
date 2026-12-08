import "dotenv/config";
import { PrismaClient, Role } from "@prisma/client";
import argon2 from "argon2";
import { z } from "zod";

const prisma = new PrismaClient();
const env = z.object({
  SEED_MANAGER_NAME: z.string().min(1),
  SEED_MANAGER_EMAIL: z.string().email(),
  SEED_MANAGER_PASSWORD: z.string().min(12),
  SEED_DEMO_SELLERS: z.enum(["true", "false"]).default("false"),
  SEED_DEMO_SELLER_PASSWORD: z.string().min(12).optional(),
}).parse(process.env);

async function main() {
  const resetManagerPassword = process.argv.includes("--reset-manager-password");
  const branches = [];
  for (let i = 1; i <= 4; i++) {
    branches.push(await prisma.branch.upsert({
      where: { code: `BR${i}` },
      update: {},
      create: { code: `BR${i}`, name: `Branch ${i}` },
    }));
  }

  const email = env.SEED_MANAGER_EMAIL.toLowerCase();
  const existingManager = await prisma.user.findUnique({ where: { email } });
  if (existingManager && existingManager.role !== Role.MANAGER) {
    throw new Error("SEED_MANAGER_EMAIL belongs to a non-Manager account. Choose a different email.");
  }
  if (!existingManager) {
    await prisma.user.create({ data: {
      name: env.SEED_MANAGER_NAME, email,
      passwordHash: await argon2.hash(env.SEED_MANAGER_PASSWORD, { type: argon2.argon2id }),
      role: Role.MANAGER,
    }});
    console.log("Created initial Manager:", email);
  } else if (resetManagerPassword) {
    await prisma.user.update({
      where: { email },
      data: { passwordHash: await argon2.hash(env.SEED_MANAGER_PASSWORD, { type: argon2.argon2id }) },
    });
    console.log("Reset Manager password from SEED_MANAGER_PASSWORD.");
  } else {
    console.log("Manager already exists; password unchanged. Use --reset-manager-password to reset it from .env.");
  }

  if (env.SEED_DEMO_SELLERS === "true") {
    if (!env.SEED_DEMO_SELLER_PASSWORD) throw new Error("SEED_DEMO_SELLER_PASSWORD required");
    for (const b of branches) {
      const sEmail = `seller${b.id}@kporgas.local`;
      if (await prisma.user.findUnique({ where: { email: sEmail } })) continue;
      const u = await prisma.user.create({ data: {
        name: `Demo Seller ${b.id}`, email: sEmail, role: Role.SELLER, branchId: b.id,
        passwordHash: await argon2.hash(env.SEED_DEMO_SELLER_PASSWORD, { type: argon2.argon2id }),
      }});
      await prisma.branchAssignment.create({ data: { userId: u.id, branchId: b.id } });
      console.log("Created demo seller:", sEmail);
    }
  }
}

main().finally(() => prisma.$disconnect());
