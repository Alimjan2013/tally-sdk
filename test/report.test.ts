import { describe, expect, it } from "vitest";
import { DEMO_ACCOUNTS } from "../src/core/demo";
import { demoTxns } from "../src/core/demo";
import { validatePatch } from "../src/core/ledger";
import { buildReport, categoryParts, findRecurring, merchantKey, sameMerchantKey, type Txn } from "../src/core/report";

const t = (p: Partial<Txn>): Txn => ({
  id: Math.random().toString(36),
  date: "2026-10-05",
  name: "x",
  account: "Revolut",
  amountEur: -10,
  kind: "Spend",
  category: null,
  share: 1,
  needsReview: false,
  notes: "",
  matched: false,
  ...p,
});

describe("buildReport", () => {
  it("counts your share, ignores transfers and exchanges, nets paybacks", () => {
    const rows = [
      t({ kind: "Earn", amountEur: 2790, category: "Salary" }),
      t({ account: "Revolut Joint", share: 0.5, amountEur: -1405, category: "Housing & Rent" }),
      t({ amountEur: -50, category: "Groceries & Food" }),
      t({ kind: "Move", amountEur: -800 }),
      t({ kind: "Move", to: "Wise", account: "Wise", amountEur: -500 }),
      t({ category: "Sent home", account: "Wise", amountEur: -497.5 }),
      t({ kind: "Spend", amountEur: 100 }),
      t({ kind: "Move", to: "Revolut Savings", amountEur: -150 }),
      t({ kind: "Move", to: "Revolut Savings", amountEur: 20 }), // taken back out of savings
      t({ amountEur: -12, needsReview: true }),
    ];
    const [m] = buildReport(rows, { tags: { apart: ["Sent home"], everyday: [] }, accounts: DEMO_ACCOUNTS }).months;
    expect(m.income).toBe(2790);
    expect(m.grossSpending).toBe(702.5 + 50 + 497.5 + 12);
    expect(m.reimbursements).toBe(100);
    expect(m.spending).toBe(702.5 + 50 + 497.5 + 12 - 100);
    expect(m.saved).toBe(130);
    expect(m.net).toBe(2790 - m.spending);
    expect(m.apart).toBe(497.5);
    expect(buildReport(rows).months[0].apart).toBe(0); // nothing is apart unless you say so
    expect(m.household).toEqual({ total: 1405, mine: 702.5 });
    expect(m.needsReview).toBe(1);
    expect(m.byCategory[0]).toEqual({ category: "Housing & Rent", amount: 702.5 });
    expect(m.byCategory.find((c) => c.category === "Uncategorised")?.amount).toBe(12);
  });

  it("shows categories after paybacks: a trip's paybacks come off its expenses' categories", () => {
    const rows = [
      t({ id: "flight", amountEur: -1600, category: "Transport & Travel", group: "trip" }),
      t({ id: "flat", amountEur: -2000, category: "Accommodation", group: "trip" }),
      t({ id: "back1", kind: "Spend", amountEur: 900, category: "Trip", group: "trip" }),
      t({ id: "back2", kind: "Spend", amountEur: 1800, category: "Trip", group: "trip" }),
      t({ id: "meal", amountEur: -30, category: "Dining & Cafes" }),
      t({ id: "half", kind: "Spend", amountEur: 15, category: "Dining & Cafes" }),
      t({ id: "room", kind: "Spend", amountEur: 50, category: "Reimbursement / Roommate" }),
    ];
    const [m] = buildReport(rows).months;
    const cat = (c: string) => m.byCategory.find((x) => x.category === c)?.amount;
    expect(cat("Transport & Travel")).toBe(400); // 1600 − 2700 × 1600/3600
    expect(cat("Accommodation")).toBe(500); // 2000 − 2700 × 2000/3600
    expect(cat("Dining & Cafes")).toBe(15);
    expect(cat("Trip")).toBeUndefined();
    expect(cat("Reimbursement / Roommate")).toBeUndefined();
    expect(m.spending).toBe(3630 - 2765);
    // the roommate payback lowers spending but no category
    expect(m.byCategory.reduce((s, c) => s + c.amount, 0)).toBe(m.spending + 50);
    expect(categoryParts(rows).get("room")).toBeUndefined();
  });

  it("drops a category paid back in full", () => {
    const [m] = buildReport([
      t({ amountEur: -100, category: "Phone & Utilities", group: "g" }),
      t({ kind: "Spend", amountEur: 100, category: "Reimbursement / Roommate", group: "g" }),
    ]).months;
    expect(m.byCategory).toEqual([]);
  });

  it("splits by month, oldest first", () => {
    const months = buildReport([t({ date: "2026-11-01" }), t({ date: "2026-09-30" })]).months.map((m) => m.month);
    expect(months).toEqual(["2026-09", "2026-11"]);
  });

  it("works on the demo data", () => {
    const r = buildReport(demoTxns());
    expect(r.months).toHaveLength(4);
    expect(r.months.every((m) => m.income > 0 && m.spending > 0)).toBe(true);
    expect(r.recurring.map((x) => x.merchant)).toEqual(expect.arrayContaining(["Avara Rent", "Spotify", "HSL"]));
    expect(r.recurring.map((x) => x.merchant)).not.toContain("Prisma");
  });
});

describe("findRecurring", () => {
  it("needs 3 months at a similar amount", () => {
    const rows = ["2026-08", "2026-09", "2026-10"].flatMap((m, i) => [
      t({ date: `${m}-06`, name: `Spotify P${1000 + i}`, amountEur: -11.99 }),
      t({ date: `${m}-08`, name: "Random Shop", amountEur: i === 2 ? -300 : -20 }),
    ]);
    rows.push(t({ date: "2026-08-09", name: "Once Only", amountEur: -5 }));
    const rec = findRecurring(rows, "2026-10-31");
    expect(rec).toHaveLength(1);
    expect(rec[0]).toMatchObject({ amount: 11.99, hits: 3 });
  });

  it("normalises merchant names", () => {
    expect(merchantKey("SPOTIFY P2A9C1")).toBe(merchantKey("Spotify P77"));
    expect(merchantKey("Helen Oy")).toBe("helen");
  });

  it("treats a payment processor prefix and a shorter name as the same shop", () => {
    expect(merchantKey("PTL*Moi Mobiili")).toBe("moi mobiili");
    expect(merchantKey("Amazon*AB12CD")).toBe("amazon");
    expect(sameMerchantKey(merchantKey("PTL*Moi Mobiili"), merchantKey("Moi"))).toBe(true);
    expect(sameMerchantKey("moi", "moikka")).toBe(false);
    const rows = ["2026-08-03", "2026-09-03", "2026-10-03"].map((date, i) => t({ date, name: i === 1 ? "Moi" : "PTL*Moi Mobiili", amountEur: -22.15 }));
    const rec = findRecurring(rows, "2026-10-31");
    expect(rec).toHaveLength(1);
    expect(rec[0].hits).toBe(3);
  });
});

describe("row edits", () => {
  it("validates edits", () => {
    expect(validatePatch({ kind: "Nope" })).toMatch(/kind/);
    expect(validatePatch({ category: "a,b" })).toMatch(/category/);
    expect(validatePatch({})).toBe("nothing to change");
    expect(validatePatch({ kind: "Move", needsReview: false })).toEqual({ kind: "Move", needsReview: false });
  });
});
