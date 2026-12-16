import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { buildDailySalesPeriod, buildDailySalesWeek } from "../src/modules/reports/reports.service.js";

describe("weekly entered sales totals", () => {
  it("sums each branch and company totals while preserving unentered days", () => {
    const report = buildDailySalesWeek(
      [{ id: 1, name: "North" }, { id: 2, name: "South" }],
      [
        { branchId: 1, closingDate: new Date("2026-12-14T00:00:00.000Z"), salesAmount: new Prisma.Decimal("12.50") },
        { branchId: 1, closingDate: new Date("2026-12-15T00:00:00.000Z"), salesAmount: new Prisma.Decimal("0.00") },
        { branchId: 2, closingDate: new Date("2026-12-14T00:00:00.000Z"), salesAmount: new Prisma.Decimal("7.50") },
      ],
      "2026-12-14",
    );

    expect(report.weekEnd).toBe("2026-12-20");
    expect(report.branches.map(branch => branch.total)).toEqual(["12.50", "7.50"]);
    expect(report.branches[0]?.amounts.slice(0, 2)).toEqual(["12.50", "0.00"]);
    expect(report.branches[1]?.amounts[1]).toBeNull();
    expect(report.company.amounts[0]).toBe("20.00");
    expect(report.company.total).toBe("20.00");
  });

  it("calculates monthly and yearly totals from the same daily entries", () => {
    const entries = [
      { branchId: 1, closingDate: new Date("2026-12-14T00:00:00.000Z"), salesAmount: new Prisma.Decimal("12.50") },
      { branchId: 2, closingDate: new Date("2026-12-14T00:00:00.000Z"), salesAmount: new Prisma.Decimal("7.50") },
    ];
    const branches = [{ id: 1, name: "North" }, { id: 2, name: "South" }];
    const week = buildDailySalesPeriod(branches, entries, "week", "2026-12-20");
    const month = buildDailySalesPeriod(branches, entries, "month", "2026-12-16");
    const year = buildDailySalesPeriod(branches, entries, "year", "2026-12-16");

    expect(week).toMatchObject({ startDate: "2026-12-14", endDate: "2026-12-20", company: { total: "20.00" } });
    expect(week.columns).toHaveLength(7);
    expect(month).toMatchObject({ startDate: "2026-12-01", endDate: "2026-12-31", company: { total: "20.00" } });
    expect(month.columns).toHaveLength(31);
    expect(year).toMatchObject({ startDate: "2026-01-01", endDate: "2026-12-31", company: { total: "20.00" } });
    expect(year.columns).toHaveLength(12);
    expect(year.company.amounts[11]).toBe("20.00");

    const leapFebruary = buildDailySalesPeriod([], [], "month", "2024-02-29");
    expect(leapFebruary.columns).toHaveLength(29);
    expect(leapFebruary.endDate).toBe("2024-02-29");
  });
});
