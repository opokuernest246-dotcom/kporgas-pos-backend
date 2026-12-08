import { z } from "zod";
import { money } from "../../utils/money.js";

const items = z.array(z.object({
  productId: z.number().int().positive(),
  quantity: z.number().int("Quantity must be a whole number.").min(1, "Quantity must be at least 1.").max(10_000),
})).min(1, "The cart is empty.").max(100)
  .refine(v => new Set(v.map(i => i.productId)).size === v.length, "Each product can appear only once in the cart.");

const discountRuleId = z.number().int().positive().nullable().optional();

/** Ghana numbers: 0XXXXXXXXX, 233XXXXXXXXX or +233XXXXXXXXX. Stored as +233XXXXXXXXX. */
export const normalizePhone = (raw: string) => {
  const digits = raw.replace(/[\s-]/g, "");
  const m = /^(?:\+233|233|0)(\d{9})$/.exec(digits);
  return m ? `+233${m[1]}` : null;
};
const phone = z.string().trim().max(20).nullable().optional().transform((v, ctx) => {
  if (!v) return null;
  const n = normalizePhone(v);
  if (!n) { ctx.addIssue({ code: "custom", message: "Enter a valid Ghana phone number." }); return z.NEVER; }
  return n;
});

// Unknown keys (e.g. a forged "total" or "unitPrice") are dropped: the server prices everything itself.
export const previewSchema = z.object({ items, discountRuleId });

const phoneRequired = z.string().trim().max(20).transform((v, ctx) => {
  const n = normalizePhone(v);
  if (!n) { ctx.addIssue({ code: "custom", message: "Enter a valid Ghana phone number." }); return z.NEVER; }
  return n;
});

export const paymentInput = z.discriminatedUnion("method", [
  z.object({ method: z.literal("CASH"), amountTendered: money }),
  z.object({ method: z.literal("OTHER"), methodLabel: z.string().trim().min(1).max(60), reference: z.string().trim().max(80).optional() }),
  z.object({ method: z.literal("MOBILE_MONEY"), phone: phoneRequired, channel: z.enum(["mtn-gh", "vodafone-gh", "tigo-gh"]), otpToken: z.string().max(100).optional() }),
  z.object({ method: z.literal("CARD") }),
]);

export const createSaleSchema = z.object({
  clientRequestId: z.string().min(16).max(64).regex(/^[A-Za-z0-9-]+$/),
  items, discountRuleId,
  customerPhone: phone,
  payment: paymentInput,
});
export type CreateSaleInput = z.infer<typeof createSaleSchema>;

export const phoneOtpSendSchema = z.object({ phone: phoneRequired });
export const phoneOtpVerifySchema = z.object({ phone: phoneRequired, code: z.string().regex(/^\d{6}$/, "Enter the 6-digit code.") });

export const salesQuery = z.object({
  branchId: z.coerce.number().int().positive().optional(),
  sellerId: z.coerce.number().int().positive().optional(),
  search: z.string().trim().max(40).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

export const receiptSmsSchema = z.object({ phone: phone });
