import "dotenv/config";
import { z } from "zod";

const optional = z.preprocess(
  value => typeof value === "string" && value.trim() === "" ? undefined : value,
  z.string().trim().min(1).optional(),
);
const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().default(4000),
  DATABASE_URL: z.string().min(1),
  CLIENT_ORIGIN: z.string().url().default("http://localhost:9000"),
  SESSION_COOKIE_NAME: z.string().default("kpg_sid"),
  SESSION_TTL_HOURS: z.coerce.number().positive().default(8),

  // ---- Payments and SMS (Phase 5). Mock mode never touches a real provider. ----
  PAYMENTS_MODE: z.enum(["mock", "hubtel"]).default("mock"),
  SMS_MODE: z.enum(["mock", "hubtel"]).default("mock"),
  HUBTEL_ENV: z.enum(["sandbox", "production"]).default("sandbox"),
  HUBTEL_API_ID: optional, HUBTEL_API_KEY: optional, HUBTEL_COLLECTION_ACCOUNT: optional,
  HUBTEL_SMS_CLIENT_ID: optional, HUBTEL_SMS_CLIENT_SECRET: optional,
  HUBTEL_RMP_BASE: optional, HUBTEL_STATUS_BASE: optional, HUBTEL_CHECKOUT_BASE: optional, HUBTEL_SMS_BASE: optional,
  HUBTEL_CALLBACK_IPS: optional, // comma-separated; when set, callbacks from other IPs are rejected
  SMS_SENDER_ID: z.string().trim().min(1).max(11).default("KPORGAS"),
  PUBLIC_API_URL: z.string().url().default("http://localhost:4000"), // must be public HTTPS for real callbacks
  PUBLIC_APP_URL: z.string().url().optional(),
  PAYMENTS_REQUIRE_PHONE_OTP: z.enum(["true", "false"]).default("true").transform(v => v === "true"),
  COMPANY_NAME: z.string().trim().min(1).default("KPORGAS ENTERPRISE"),
}).superRefine((v, ctx) => {
  const need = (cond: boolean, keys: string[], why: string) => {
    if (!cond) return;
    for (const k of keys) if (!(v as Record<string, unknown>)[k]) ctx.addIssue({ code: "custom", path: [k], message: `${k} is required ${why}` });
  };
  need(v.PAYMENTS_MODE === "hubtel", ["HUBTEL_API_ID", "HUBTEL_API_KEY", "HUBTEL_COLLECTION_ACCOUNT"], "when PAYMENTS_MODE=hubtel");
  need(v.SMS_MODE === "hubtel", ["HUBTEL_SMS_CLIENT_ID", "HUBTEL_SMS_CLIENT_SECRET"], "when SMS_MODE=hubtel");
  if (v.NODE_ENV === "production") {
    if (v.PAYMENTS_MODE !== "hubtel") ctx.addIssue({ code: "custom", path: ["PAYMENTS_MODE"], message: "Mock payments are not allowed in production." });
    if (v.SMS_MODE !== "hubtel") ctx.addIssue({ code: "custom", path: ["SMS_MODE"], message: "Mock SMS is not allowed in production." });
    if (!v.PUBLIC_API_URL.startsWith("https://")) ctx.addIssue({ code: "custom", path: ["PUBLIC_API_URL"], message: "PUBLIC_API_URL must be https in production." });
  }
});

export const env = schema.parse(process.env);
export const appUrl = env.PUBLIC_APP_URL ?? env.CLIENT_ORIGIN;
export const isProd = env.NODE_ENV === "production";
