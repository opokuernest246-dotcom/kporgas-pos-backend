import "dotenv/config";
import { z } from "zod";

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().default(4000),
  DATABASE_URL: z.string().min(1),
  CLIENT_ORIGIN: z.string().url().default("http://localhost:9000"),
  SESSION_COOKIE_NAME: z.string().default("kpg_sid"),
  SESSION_TTL_HOURS: z.coerce.number().positive().default(8),

  COMPANY_NAME: z.string().trim().min(1).default("KPORGAS ENTERPRISE"),
});

export const env = schema.parse(process.env);
export const isProd = env.NODE_ENV === "production";
