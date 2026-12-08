import { appUrl } from "../../config/env.js";
import { ProviderError, type PaymentProvider, type StatusResult } from "./provider.js";

/**
 * Development stand-in for Hubtel. It behaves like the provider (pending until resolved, status check is the truth)
 * but no money moves and nothing is sent to a real phone. Disabled in production by env validation.
 * Test numbers mirror Hubtel's sandbox: 233240000001 approves after ~3s, ...02/03 fail, ...08 is rejected.
 */
interface Entry { state: "PAID" | "UNPAID"; amount: string | null; checkoutId: string }
const store = new Map<string, Entry>();

export type MockResolver = (reference: string, failed?: boolean) => void;
let autoResolve: MockResolver | null = null;
export const setMockAutoResolver = (fn: MockResolver) => { autoResolve = fn; };

/** Simulates the provider changing state. The app still verifies through checkStatus() like in real life. */
export function mockSetOutcome(reference: string, outcome: "paid" | "failed", amountOverride?: string) {
  const e = store.get(reference) ?? { state: "UNPAID" as const, amount: null, checkoutId: `mock-${reference}` };
  store.set(reference, { ...e, state: outcome === "paid" ? "PAID" : "UNPAID", amount: amountOverride ?? e.amount });
}

export const mockProvider: PaymentProvider = {
  name: "MOCK",
  async receiveMoney(p) {
    if (p.msisdn === "233240000008") throw new ProviderError("The number is not registered for mobile money.", "REJECTED", "4000");
    store.set(p.reference, { state: "UNPAID", amount: p.amount, checkoutId: `mock-${p.reference}` });
    if (p.msisdn === "233240000001") setTimeout(() => { mockSetOutcome(p.reference, "paid"); autoResolve?.(p.reference); }, 3000);
    if (p.msisdn === "233240000002" || p.msisdn === "233240000003") setTimeout(() => autoResolve?.(p.reference, true), 3000);
    return { providerTransactionId: `mock-${p.reference}` };
  },
  async createCheckout(p) {
    store.set(p.reference, { state: "UNPAID", amount: p.amount, checkoutId: `mock-${p.reference}` });
    return { checkoutUrl: `${appUrl}/mock-pay/${p.reference}`, providerTransactionId: `mock-${p.reference}` };
  },
  async checkStatus(reference): Promise<StatusResult> {
    const e = store.get(reference);
    return { state: e?.state ?? "UNPAID", amount: e?.amount ?? null, providerTransactionId: e ? e.checkoutId : null, externalTransactionId: e?.state === "PAID" ? `ext-${reference}` : null };
  },
};
