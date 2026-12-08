import { app } from "./app.js";
import { env } from "./config/env.js";
import { prisma } from "./config/db.js";
import { startBackgroundJobs } from "./modules/payments/payments.service.js";

const server = app.listen(env.PORT, () => console.log(`KPORGAS API listening on :${env.PORT}`));
startBackgroundJobs();
console.log(`Payments: ${env.PAYMENTS_MODE}${env.PAYMENTS_MODE === "hubtel" ? ` (${env.HUBTEL_ENV})` : " (no real money moves)"} | SMS: ${env.SMS_MODE}`);
const shutdown = async () => { server.close(); await prisma.$disconnect(); process.exit(0); };
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
