import { env } from "../../config/env.js";
import { ProviderError, type PaymentProvider, type StatusResult } from "./provider.js";

// Endpoints and fields follow developers.hubtel.com (Direct Receive Money, Online Checkout, Transaction Status Check).
// Sandbox hosts for rmp and api-txnstatus are documented; payproxyapi and sms follow the documented prefix pattern
// and can be overridden with HUBTEL_CHECKOUT_BASE / HUBTEL_SMS_BASE.
const SANDBOX = "https://developers.hubtel.com/sandbox/v1";
export const hubtelBases = () => {
  const prod = env.HUBTEL_ENV === "production";
  return {
    rmp: env.HUBTEL_RMP_BASE ?? (prod ? "https://rmp.hubtel.com" : `${SANDBOX}/rmp`),
    status: env.HUBTEL_STATUS_BASE ?? (prod ? "https://api-txnstatus.hubtel.com" : `${SANDBOX}/api-txnstatus`),
    checkout: env.HUBTEL_CHECKOUT_BASE ?? (prod ? "https://payproxyapi.hubtel.com" : `${SANDBOX}/payproxyapi`),
    sms: env.HUBTEL_SMS_BASE ?? (prod ? "https://sms.hubtel.com" : `${SANDBOX}/sms`),
  };
};

export const basicAuth = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;

export async function hubtelFetch(url: string, init: RequestInit): Promise<{ status: number; json: any }> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
    const text = await res.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON body */ }
    return { status: res.status, json };
  } catch {
    throw new ProviderError("Could not reach the payment provider.", "UNAVAILABLE");
  }
}

const auth = () => basicAuth(env.HUBTEL_API_ID!, env.HUBTEL_API_KEY!);
const num = (v: string) => Number(v); // 2-decimal amounts only; Hubtel's API takes JSON numbers
const safeText = (s: string) => s.replace(/[^A-Za-z0-9 .,-]/g, "").slice(0, 100) || "Purchase"; // special characters are rejected

export const hubtelProvider: PaymentProvider = {
  name: "HUBTEL",

  async receiveMoney(p) {
    const { status, json } = await hubtelFetch(`${hubtelBases().rmp}/merchantaccount/merchants/${env.HUBTEL_COLLECTION_ACCOUNT}/receive/mobilemoney`, {
      method: "POST", headers: { Authorization: auth(), "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ CustomerMsisdn: p.msisdn, Channel: p.channel, Amount: num(p.amount), PrimaryCallbackUrl: p.callbackUrl,
        Description: safeText(p.description), ClientReference: p.reference }),
    });
    const code = String(json?.ResponseCode ?? "");
    // 0001 = accepted, final result arrives by callback. 0000 is also treated as "accepted"; we still verify before completing.
    if (code === "0001" || code === "0000") return { providerTransactionId: json?.Data?.TransactionId };
    if (status >= 500 || status === 403 || status === 0 || !json) throw new ProviderError("The payment provider is not available right now.", "UNAVAILABLE", code || String(status));
    throw new ProviderError(json?.Message || "The payment provider refused this request.", "REJECTED", code || String(status));
  },

  async createCheckout(p) {
    const { status, json } = await hubtelFetch(`${hubtelBases().checkout}/items/initiate`, {
      method: "POST", headers: { Authorization: auth(), "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ totalAmount: num(p.amount), description: safeText(p.description), callbackUrl: p.callbackUrl, returnUrl: p.returnUrl,
        cancellationUrl: p.cancellationUrl, merchantAccountNumber: env.HUBTEL_COLLECTION_ACCOUNT, clientReference: p.reference }),
    });
    if (json?.responseCode === "0000" && json?.data?.checkoutUrl) return { checkoutUrl: json.data.checkoutUrl, providerTransactionId: json.data.checkoutId };
    if (status >= 500 || status === 403 || !json) throw new ProviderError("The payment provider is not available right now.", "UNAVAILABLE", String(status));
    throw new ProviderError(json?.data?.message || json?.status || "The payment provider refused this request.", "REJECTED", String(json?.responseCode ?? status));
  },

  /** The only source of truth for "was this paid". Hubtel callbacks are never trusted on their own. */
  async checkStatus(reference): Promise<StatusResult> {
    const url = `${hubtelBases().status}/transactions/${env.HUBTEL_COLLECTION_ACCOUNT}/status?clientReference=${encodeURIComponent(reference)}`;
    const { status, json } = await hubtelFetch(url, { method: "GET", headers: { Authorization: auth(), Accept: "application/json" } });
    if (status === 403 || status >= 500 || !json?.data) {
      throw new ProviderError(status === 403 ? "Hubtel rejected the status check (is this server's IP allowlisted?)." : "Could not verify the payment with Hubtel.", "UNAVAILABLE", String(status));
    }
    const d = json.data;
    const state = String(d.status).toLowerCase() === "paid" ? "PAID" : String(d.status).toLowerCase() === "refunded" ? "REFUNDED" : "UNPAID";
    return { state, amount: d.amount == null ? null : Number(d.amount).toFixed(2), providerTransactionId: d.transactionId ?? null, externalTransactionId: d.externalTransactionId ?? null };
  },
};
