import { randomUUID } from "node:crypto";
import { env } from "../../config/env.js";
import { basicAuth, hubtelBases, hubtelFetch } from "../payments/hubtel.provider.js";

export interface SmsProvider {
  name: "HUBTEL" | "MOCK";
  send(p: { to: string; content: string }): Promise<{ accepted: boolean; messageId?: string; error?: string }>;
  status(messageId: string): Promise<{ status: "DELIVERED" | "SUBMITTED" | "FAILED"; raw: string }>;
}

const digits = (e164: string) => e164.replace("+", ""); // Hubtel wants 233XXXXXXXXX

const FAILED_WORDS = ["undeliverable", "failed", "unrouteable", "error", "rejected", "blacklisted", "nack"];

// Sender ID is max 11 chars. Delivery is only ever reported from the provider's status check (Hubtel DLR).
const hubtelSms: SmsProvider = {
  name: "HUBTEL",
  async send({ to, content }) {
    const { json, status } = await hubtelFetch(`${hubtelBases().sms}/v1/messages/send`, {
      method: "POST", headers: { Authorization: basicAuth(env.HUBTEL_SMS_CLIENT_ID!, env.HUBTEL_SMS_CLIENT_SECRET!), "Content-Type": "application/json" },
      body: JSON.stringify({ From: env.SMS_SENDER_ID, To: digits(to), Content: content }),
    }).catch(() => ({ json: null, status: 0 }));
    if (json && json.status === 0 && json.messageId) return { accepted: true, messageId: String(json.messageId) };
    return { accepted: false, error: json?.statusDescription ?? `Gateway error (HTTP ${status || "unreachable"})` };
  },
  async status(messageId) {
    const { json } = await hubtelFetch(`${hubtelBases().sms}/v1/messages/${encodeURIComponent(messageId)}`, {
      method: "GET", headers: { Authorization: basicAuth(env.HUBTEL_SMS_CLIENT_ID!, env.HUBTEL_SMS_CLIENT_SECRET!) },
    });
    const raw = String(json?.status ?? "unknown");
    const l = raw.toLowerCase();
    return { status: l === "delivered" ? "DELIVERED" : FAILED_WORDS.some(w => l.includes(w)) ? "FAILED" : "SUBMITTED", raw };
  },
};

// Mock: never claims delivery. Numbers ending 9999999 simulate a gateway refusal.
const mockSms: SmsProvider = {
  name: "MOCK",
  async send({ to, content }) {
    if (to.endsWith("9999999")) return { accepted: false, error: "Mock gateway: invalid destination" };
    if (env.NODE_ENV !== "test") console.log(`[mock-sms] to ${to}: ${content.replace(/\n/g, " | ")}`);
    return { accepted: true, messageId: `mock-${randomUUID()}` };
  },
  async status() { return { status: "SUBMITTED", raw: "mock: delivery is never confirmed" }; },
};

export const getSmsProvider = (): SmsProvider => (env.SMS_MODE === "hubtel" ? hubtelSms : mockSms);
