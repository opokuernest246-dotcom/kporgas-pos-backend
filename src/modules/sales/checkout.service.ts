import type { AuthUser } from "../../types/express.js";
import { createPendingSale } from "../payments/payments.service.js";
import type { CreateSaleInput } from "./sales.schemas.js";
import { createCompletedSale } from "./sales.service.js";

/** Cash and "other" complete immediately. Mobile Money and Card stay pending until the provider confirms payment. */
export async function checkout(seller: AuthUser, input: CreateSaleInput) {
  const m = input.payment.method;
  if (m === "CASH" || m === "OTHER") return createCompletedSale(seller, input as Parameters<typeof createCompletedSale>[1]);
  return createPendingSale(seller, input as Parameters<typeof createPendingSale>[1]);
}
