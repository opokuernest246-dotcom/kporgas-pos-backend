import { prisma } from "../../config/db.js";
import { getSmsProvider } from "./sms.providers.js";
import type { SmsPurpose } from "@prisma/client";

/** Sends and records one SMS. Never throws: an SMS problem must not affect a completed sale. */
export async function sendSms(p: { to: string; content: string; purpose: SmsPurpose; saleId?: number | null; sentById?: number | null; storedContent?: string }) {
  const provider = getSmsProvider();
  const log = await prisma.smsLog.create({ data: {
    purpose: p.purpose, saleId: p.saleId ?? null, recipient: p.to, content: p.storedContent ?? p.content, provider: provider.name, sentById: p.sentById ?? null,
  }});
  try {
    const r = await provider.send({ to: p.to, content: p.content });
    return prisma.smsLog.update({ where: { id: log.id }, data: r.accepted
      ? { status: "SUBMITTED", providerMessageId: r.messageId, providerStatus: "submitted" }
      : { status: "FAILED", error: (r.error ?? "Gateway refused the message").slice(0, 255) } });
  } catch (e) {
    return prisma.smsLog.update({ where: { id: log.id }, data: { status: "FAILED", error: (e instanceof Error ? e.message : "Unexpected SMS error").slice(0, 255) } });
  }
}

/** Asks the provider what really happened to a message. Only this can mark an SMS as DELIVERED. */
export async function refreshSmsStatus(id: number) {
  const log = await prisma.smsLog.findUnique({ where: { id } });
  if (!log || !log.providerMessageId || log.status === "DELIVERED" || log.status === "FAILED") return log;
  try {
    const r = await getSmsProvider().status(log.providerMessageId);
    return prisma.smsLog.update({ where: { id }, data: { status: r.status, providerStatus: r.raw.slice(0, 60), lastCheckedAt: new Date() } });
  } catch {
    return prisma.smsLog.update({ where: { id }, data: { lastCheckedAt: new Date() } });
  }
}

export const maskPhone = (p: string) => (p.length > 6 ? `${p.slice(0, 4)}***${p.slice(-3)}` : p);
