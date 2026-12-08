import { env } from "../../config/env.js";
import { hubtelProvider } from "./hubtel.provider.js";
import { mockProvider } from "./mock.provider.js";
import type { PaymentProvider } from "./provider.js";

export const getPaymentProvider = (): PaymentProvider => (env.PAYMENTS_MODE === "hubtel" ? hubtelProvider : mockProvider);

/** Ghana prefixes -> Hubtel channel. Only a suggestion: number portability means the seller can override it. */
const PREFIXES: Record<string, "mtn-gh" | "vodafone-gh" | "tigo-gh"> = {
  "24": "mtn-gh", "25": "mtn-gh", "53": "mtn-gh", "54": "mtn-gh", "55": "mtn-gh", "59": "mtn-gh",
  "20": "vodafone-gh", "50": "vodafone-gh", "26": "tigo-gh", "27": "tigo-gh", "56": "tigo-gh", "57": "tigo-gh",
};
export const suggestChannel = (e164: string) => PREFIXES[e164.replace("+233", "").slice(0, 2)] ?? null;
