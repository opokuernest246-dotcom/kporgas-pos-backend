import argon2 from "argon2";
import { prisma } from "./src/config/db.js";

async function main() {
  const passwordHash = await argon2.hash("Francis@1234");

  const user = await prisma.user.upsert({
    where: {
      email: "francis@kporgas.com",
    },
    update: {
      passwordHash,
      isActive: true,
    },
    create: {
      name: "KPORGAS Manager",
      email: "francis@kporgas.com",
      passwordHash,
      role: "MANAGER",
      branchId: null,
      isActive: true,
    },
  });

  console.log("Manager account ready:", user.email);
}

main()
  .catch(console.error)
  .finally(async () => {
    await prisma.$disconnect();
  });