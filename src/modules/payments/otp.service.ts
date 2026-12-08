import crypto from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "../../config/db.js";
import { env } from "../../config/env.js";
import { AppError, badRequest } from "../../utils/errors.js";
import { sendSms } from "../sms/sms.service.js";

const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
const OTP_TTL_MS = 10 * 60_000;
const TOKEN_TTL_MS = 15 * 60_000;

export async function sendPhoneOtp(phone: string, userId: number) {
  const since = new Date(Date.now() - OTP_TTL_MS);
  const recent = await prisma.phoneOtp.findMany({ where: { phone, createdAt: { gte: since } }, orderBy: { id: "desc" } });
  if (recent.length >= 3) throw new AppError(429, "RATE_LIMITED", "Too many codes sent to this number. Try again in a few minutes.");
  if (recent[0] && Date.now() - recent[0].createdAt.getTime() < 30_000) throw new AppError(429, "RATE_LIMITED", "Please wait 30 seconds before asking for another code.");

  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
  const row = await prisma.phoneOtp.create({ data: { phone, codeHash: "", expiresAt: new Date(Date.now() + OTP_TTL_MS), createdById: userId } });
  await prisma.phoneOtp.update({ where: { id: row.id }, data: { codeHash: sha(`${row.id}:${code}`) } });

  const sms = await sendSms({ to: phone, purpose: "OTP", sentById: userId,
    content: `${env.COMPANY_NAME}: your payment code is ${code}. Do not share it. Valid for 10 minutes.`,
    storedContent: `${env.COMPANY_NAME}: payment code (hidden)` });
  if (sms.status === "FAILED") throw new AppError(502, "SMS_FAILED", "The code could not be sent. Check the number and try again.");
  // Dev convenience only: lets you test without a real phone. Never returned in production (mock SMS is blocked there).
  return { sent: true, ...(env.SMS_MODE === "mock" && env.NODE_ENV !== "production" ? { devCode: code } : {}) };
}

export async function verifyPhoneOtp(phone: string, code: string) {
  const row = await prisma.phoneOtp.findFirst({ where: { phone, verifiedAt: null, expiresAt: { gt: new Date() } }, orderBy: { id: "desc" } });
  if (!row || row.attempts >= 5) throw badRequest("That code has expired. Ask for a new one.");
  if (row.codeHash !== sha(`${row.id}:${code}`)) {
    await prisma.phoneOtp.update({ where: { id: row.id }, data: { attempts: { increment: 1 } } });
    throw badRequest("That code is not correct.");
  }
  const token = crypto.randomBytes(24).toString("base64url");
  await prisma.phoneOtp.update({ where: { id: row.id }, data: { verifiedAt: new Date(), tokenHash: sha(token) } });
  return { otpToken: token };
}

/** Consumes a verification token inside the sale transaction (single use, bound to the phone number). */
export async function consumeOtpToken(tx: Prisma.TransactionClient, phone: string, token: string | undefined) {
  if (!env.PAYMENTS_REQUIRE_PHONE_OTP) return;
  if (!token) throw badRequest("Verify the customer's Mobile Money number first.");
  const row = await tx.phoneOtp.findUnique({ where: { tokenHash: sha(token) } });
  if (!row || row.phone !== phone || row.consumedAt || !row.verifiedAt || Date.now() - row.verifiedAt.getTime() > TOKEN_TTL_MS) {
    throw badRequest("The number verification has expired. Verify the number again.");
  }
  await tx.phoneOtp.update({ where: { id: row.id }, data: { consumedAt: new Date() } });
}
