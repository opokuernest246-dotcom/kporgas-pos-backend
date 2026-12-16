import type { AuthUser } from "../../types/express.js";
import type { CreateSaleInput } from "./sales.schemas.js";
import { createCompletedSale } from "./sales.service.js";

/** Cash and manually confirmed tenders complete immediately. */
export async function checkout(seller: AuthUser, input: CreateSaleInput) {
  return createCompletedSale(seller, input);
}
