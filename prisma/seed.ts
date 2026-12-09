import "dotenv/config";
import { PrismaClient, Role, type Prisma } from "@prisma/client";
import argon2 from "argon2";

const prisma = new PrismaClient();

async function syncUsersSequence(): Promise<void> {
  await prisma.$executeRawUnsafe(`
    SELECT setval(
      pg_get_serial_sequence('users', 'id'),
      COALESCE((SELECT MAX(id) FROM users), 1),
      true
    );
  `);
}

async function main(): Promise<void> {
  await syncUsersSequence();

  const managerEmail = (
    process.env.SEED_MANAGER_EMAIL ?? "manager@kporgas.local"
  )
    .trim()
    .toLowerCase();
  const managerPassword =
    process.env.SEED_MANAGER_PASSWORD ?? "ChangeMe123!";
  const managerName = (process.env.SEED_MANAGER_NAME ?? "Store Manager").trim();
  const managerPhone = process.env.SEED_MANAGER_PHONE?.trim() || null;

  const passwordHash = await argon2.hash(managerPassword);

  const managerUpdate: Prisma.UserUpdateInput = {
    name: managerName,
    phone: managerPhone,
    passwordHash,
    role: Role.MANAGER,
    branch: { disconnect: true },
    isActive: true,
  };

  const managerCreate: Prisma.UserCreateInput = {
    name: managerName,
    email: managerEmail,
    phone: managerPhone,
    passwordHash,
    role: Role.MANAGER,
    isActive: true,
  };

  const manager = await prisma.user.upsert({
    where: { email: managerEmail },
    update: managerUpdate,
    create: managerCreate,
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      branchId: true,
      isActive: true,
    },
  });

  console.log("Seeded MANAGER user:", manager);
}

main()
  .catch((err: unknown) => {
    console.error("Seed error:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });