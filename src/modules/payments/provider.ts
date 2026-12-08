export class ProviderError extends Error {
  /** REJECTED = the provider definitely refused. UNAVAILABLE = we do not know what happened (timeout, 5xx, blocked IP). */
  constructor(message: string, public kind: "REJECTED" | "UNAVAILABLE", public code?: string) { super(message); }
}

export interface StatusResult {
  state: "PAID" | "UNPAID" | "REFUNDED";
  amount: string | null;
  providerTransactionId: string | null;
  externalTransactionId: string | null;
}

export interface PaymentProvider {
  name: "HUBTEL" | "MOCK";
  receiveMoney(p: { reference: string; amount: string; msisdn: string; channel: string; description: string; callbackUrl: string }): Promise<{ providerTransactionId?: string }>;
  createCheckout(p: { reference: string; amount: string; description: string; callbackUrl: string; returnUrl: string; cancellationUrl: string }): Promise<{ checkoutUrl: string; providerTransactionId?: string }>;
  checkStatus(reference: string): Promise<StatusResult>;
}
