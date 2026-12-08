import { describe, expect, it } from "vitest";
import { calculateTotals, type TaxConfig } from "../src/modules/sales/pricing.js";

const noTax: TaxConfig = { enabled: false, name: "Tax", ratePercent: "0", mode: "EXCLUSIVE" };
const lines = [{ unitPrice: "10.00", quantity: 3 }, { unitPrice: "5.50", quantity: 2 }];

describe("sale pricing (exact decimals)", () => {
  it("adds line totals with no tax or discount by default", () => {
    const t = calculateTotals(lines, null, noTax);
    expect(t.subtotal.toFixed(2)).toBe("41.00");
    expect(t.total.toFixed(2)).toBe("41.00");
    expect(t.taxAmount.toFixed(2)).toBe("0.00");
  });
  it("avoids floating point errors", () => {
    expect(calculateTotals([{ unitPrice: "0.10", quantity: 3 }], null, noTax).total.toFixed(2)).toBe("0.30");
  });
  it("applies percentage and fixed discounts, never below zero", () => {
    expect(calculateTotals(lines, { type: "PERCENT", value: "10.00" }, noTax).total.toFixed(2)).toBe("36.90");
    expect(calculateTotals(lines, { type: "FIXED", value: "5.00" }, noTax).total.toFixed(2)).toBe("36.00");
    expect(calculateTotals(lines, { type: "FIXED", value: "500.00" }, noTax).total.toFixed(2)).toBe("0.00");
  });
  it("rounds half up to 2 places", () => {
    expect(calculateTotals([{ unitPrice: "10.05", quantity: 1 }], { type: "PERCENT", value: "10.00" }, noTax).discountAmount.toFixed(2)).toBe("1.01");
  });
  it("adds exclusive tax after the discount", () => {
    const t = calculateTotals(lines, { type: "PERCENT", value: "10.00" }, { enabled: true, name: "VAT", ratePercent: "12.50", mode: "EXCLUSIVE" });
    expect(t.taxAmount.toFixed(2)).toBe("4.61"); // 36.90 x 12.5% = 4.6125
    expect(t.total.toFixed(2)).toBe("41.51");
  });
  it("extracts inclusive tax without changing the total", () => {
    const t = calculateTotals([{ unitPrice: "10.00", quantity: 1 }], null, { enabled: true, name: "VAT", ratePercent: "10", mode: "INCLUSIVE" });
    expect(t.total.toFixed(2)).toBe("10.00");
    expect(t.taxAmount.toFixed(2)).toBe("0.91");
  });
});
