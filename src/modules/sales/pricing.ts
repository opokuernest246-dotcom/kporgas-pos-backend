import { Prisma } from "@prisma/client";

const D = Prisma.Decimal;
type Dec = Prisma.Decimal;

export interface TaxConfig { enabled: boolean; name: string; ratePercent: string; mode: "EXCLUSIVE" | "INCLUSIVE" }
export interface DiscountInput { type: "PERCENT" | "FIXED"; value: string }

const round2 = (d: Dec) => d.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

/**
 * All sale arithmetic lives here, with exact decimals (never floats), rounded half-up to 2 places.
 * Order: line totals -> subtotal -> order discount -> tax. Exclusive tax is added; inclusive tax is extracted from the price.
 */
export function calculateTotals(lines: { unitPrice: string; quantity: number }[], discount: DiscountInput | null, tax: TaxConfig) {
  const lineTotals = lines.map(l => round2(new D(l.unitPrice).mul(l.quantity)));
  const subtotal = lineTotals.reduce((a, b) => a.add(b), new D(0));

  let discountAmount = new D(0);
  if (discount) {
    discountAmount = discount.type === "PERCENT"
      ? round2(subtotal.mul(discount.value).div(100))
      : round2(D.min(new D(discount.value), subtotal));
  }
  const net = subtotal.sub(discountAmount);

  let taxAmount = new D(0);
  let total = net;
  if (tax.enabled && new D(tax.ratePercent).gt(0)) {
    const rate = new D(tax.ratePercent).div(100);
    if (tax.mode === "EXCLUSIVE") {
      taxAmount = round2(net.mul(rate));
      total = net.add(taxAmount);
    } else {
      taxAmount = round2(net.sub(net.div(rate.add(1))));
    }
  }
  return { lineTotals, subtotal, discountAmount, taxAmount, total };
}
