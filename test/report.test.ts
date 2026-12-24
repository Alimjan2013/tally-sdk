import { describe, expect, it } from "vitest";
import { DEMO_ACCOUNTS } from "../src/core/demo";
import { demoTxns } from "../src/core/demo";
import { validatePatch } from "../src/core/ledger";
import { buildReport, categoryParts, findRecurring, merchantKey, myAmount, sameMerchantKey, type Txn } from "../src/core/report";
import { ruleFor } from "../src/core/merchant-rules";
import { shareCents } from "../src/core/util";

const t = (p: Partial<Txn>): Txn => ({
  id: Math.random().toString(36),
  date: "2026-10-05",
  name: "x",
  account: "Everyday",
  amountHome: -10,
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
      t({ kind: "Earn", amountHome: 3150, category: "Salary" }),
      t({ account: "Our Home", share: 0.5, amountHome: -1040, category: "Housing" }),
      t({ amountHome: -50, category: "Groceries" }),
      t({ kind: "Move", amountHome: -800 }),
      t({ kind: "Move", to: "Travel Money", account: "Travel Money", amountHome: -500 }),
      t({ category: "Summer House", account: "Travel Money", amountHome: -420 }),
      t({ kind: "Spend", amountHome: 100 }),
      t({ kind: "Move", to: "Rainy Day", amountHome: -150 }),
      t({ kind: "Move", to: "Rainy Day", amountHome: 20 }), // taken back out of savings
      t({ amountHome: -12, needsReview: true }),
    ];
    const [m] = buildReport(rows, { tags: { apart: ["Summer House"], everyday: [] }, accounts: DEMO_ACCOUNTS }).months;
    expect(m.income).toBe(3150);
    expect(m.grossSpending).toBe(520 + 50 + 420 + 12);
    expect(m.reimbursements).toBe(100);
    expect(m.spending).toBe(520 + 50 + 420 + 12 - 100);
    expect(m.saved).toBe(130);
    expect(m.net).toBe(3150 - m.spending);
    expect(m.apart).toBe(420);
    expect(buildReport(rows).months[0].apart).toBe(0); // nothing is apart unless you say so
    expect(m.household).toEqual({ total: 1040, mine: 520 });
    expect(m.needsReview).toBe(1);
    expect(m.byCategory[0]).toEqual({ category: "Housing", amount: 520 });
    expect(m.byCategory.find((c) => c.category === "Uncategorised")?.amount).toBe(12);
  });

  it("shows categories after paybacks: a trip's paybacks come off its expenses' categories", () => {
    const rows = [
      t({ id: "flight", amountHome: -1600, category: "Travel", group: "trip" }),
      t({ id: "flat", amountHome: -2000, category: "Lodging", group: "trip" }),
      t({ id: "back1", kind: "Spend", amountHome: 900, category: "Trip", group: "trip" }),
      t({ id: "back2", kind: "Spend", amountHome: 1800, category: "Trip", group: "trip" }),
      t({ id: "meal", amountHome: -30, category: "Restaurants" }),
      t({ id: "half", kind: "Spend", amountHome: 15, category: "Restaurants" }),
      t({ id: "room", kind: "Spend", amountHome: 50, category: "Paid Back" }),
    ];
    const [m] = buildReport(rows).months;
    const cat = (c: string) => m.byCategory.find((x) => x.category === c)?.amount;
    expect(cat("Travel")).toBe(400); // 1600 − 2700 × 1600/3600
    expect(cat("Lodging")).toBe(500); // 2000 − 2700 × 2000/3600
    expect(cat("Restaurants")).toBe(15);
    expect(cat("Trip")).toBeUndefined();
    expect(cat("Paid Back")).toBeUndefined();
    expect(m.spending).toBe(3630 - 2765);
    // the roommate payback lowers spending but no category
    expect(m.byCategory.reduce((s, c) => s + c.amount, 0)).toBe(m.spending + 50);
    expect(categoryParts(rows).get("room")).toBeUndefined();
  });

  it("drops a category paid back in full", () => {
    const [m] = buildReport([
      t({ amountHome: -100, category: "Utilities", group: "g" }),
      t({ kind: "Spend", amountHome: 100, category: "Paid Back", group: "g" }),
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
    expect(r.recurring.map((x) => x.merchant)).toEqual(expect.arrayContaining(["Mortgage", "Netflix", "Car insurance"]));
    expect(r.recurring.map((x) => x.merchant)).not.toContain("Prisma");
  });
});

describe("findRecurring", () => {
  it("needs 3 months at a similar amount", () => {
    const rows = ["2026-08", "2026-09", "2026-10"].flatMap((m, i) => [
      t({ date: `${m}-06`, name: `Spotify P${1000 + i}`, amountHome: -11.99 }),
      t({ date: `${m}-08`, name: "Random Shop", amountHome: i === 2 ? -300 : -20 }),
    ]);
    rows.push(t({ date: "2026-08-09", name: "Once Only", amountHome: -5 }));
    const rec = findRecurring(rows, "2026-10-31");
    expect(rec).toHaveLength(1);
    expect(rec[0]).toMatchObject({ amount: 11.99, hits: 3 });
  });

  it("allows one new price after three at the old one, not a shop that varies", () => {
    const rows = (amounts: number[]) => amounts.map((a, i) => t({ date: `2026-${String(11 - amounts.length + i).padStart(2, "0")}-06`, name: "Streambox", amountHome: -a }));
    const found = (amounts: number[], known?: Set<string>) => findRecurring(rows(amounts), "2026-10-31", undefined, known).length;
    const known = new Set(["streambox"]);
    for (const amounts of [[10, 10, 10, 13], [10, 10, 10, 11.5], [13, 13, 13, 10]]) {
      expect(found(amounts, known)).toBe(1);
      expect(found(amounts)).toBe(0); // not seen before: one odd bill says nothing yet
      expect(found([...amounts, amounts.at(-1)!])).toBe(1);
    }
    // Too few at the old price, something else bought, or bills that are only alike.
    for (const amounts of [[10, 10, 13], [10, 10, 10, 30], [10, 14, 10, 13], [10, 10, 10, 13, 17], [10, 10, 10, 13, 15], [48, 45, 52, 80]]) expect(found(amounts, known)).toBe(0);
  });

  it("normalises merchant names", () => {
    expect(merchantKey("SPOTIFY P2A9C1")).toBe(merchantKey("Spotify P77"));
    expect(merchantKey("Helen Oy")).toBe("helen");
  });

  it("treats a payment processor prefix and a shorter name as the same shop", () => {
    expect(merchantKey("PTL*Telco Mobile")).toBe("telco mobile");
    expect(merchantKey("Amazon*AB12CD")).toBe("amazon");
    expect(sameMerchantKey(merchantKey("PTL*Telco Mobile"), merchantKey("Telco"))).toBe(true);
    expect(sameMerchantKey("telco", "telcoma")).toBe(false);
    const rows = ["2026-08-03", "2026-09-03", "2026-10-03"].map((date, i) => t({ date, name: i === 1 ? "Telco" : "PTL*Telco Mobile", amountHome: -22.15 }));
    const rec = findRecurring(rows, "2026-10-31");
    expect(rec).toHaveLength(1);
    expect(rec[0].hits).toBe(3);
  });

  it("keeps a company's separate businesses apart, in both directions", () => {
    expect(["Uber *eats Help.uber.com", "Uber * Eats Pending", "Uber Eats"].map(merchantKey)).toEqual(["uber eats", "uber eats", "uber eats"]);
    expect(["Uber *trip Help.uber.com", "Uber", "UBER *ONE MEMBERSHIP"].map(merchantKey)).toEqual(["uber", "uber", "uber"]);
    for (const [company, other] of [["Uber", "Uber *eats"], ["Bolt", "Bolt Food"], ["Wolt", "Wolt Market Kallio"]]) {
      expect(sameMerchantKey(merchantKey(company), merchantKey(other))).toBe(false);
      expect(ruleFor(other, [{ merchant: merchantKey(company) }])).toBeNull();
      expect(ruleFor(company, [{ merchant: merchantKey(other) }])).toBeNull();
      expect(ruleFor(other, [{ merchant: merchantKey(other) }])).not.toBeNull();
    }
    // A longer name of the same shop is still that shop.
    expect(sameMerchantKey("wolt market", merchantKey("Wolt Market Kallio"))).toBe(true);
    expect(sameMerchantKey("whole foods", "whole foods market")).toBe(true);
    expect(ruleFor("Kiosk Corner", [{ merchant: "kiosk" }])).not.toBeNull();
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

describe("money adds up to the cent", () => {
  const spend = (id: string, amountHome: number, share: number, category: string, extra: Partial<Txn> = {}): Txn =>
    ({ id, date: "2026-11-05", name: id, kind: "Spend", category, amountHome, share, account: "Main", needsReview: false, notes: "", ...extra }) as Txn;

  it("a row's part is rounded once, to whole cents", () => {
    expect(myAmount(spend("a", -10.01, 0.5, "Dining"))).toBe(-5);
    expect(myAmount(spend("d", -10.03, 0.5, "Dining"))).toBe(-5.02);
    expect(myAmount(spend("b", -10, 1 / 3, "Dining"))).toBe(-3.33);
    expect(myAmount(spend("c", 10.01, 0.5, "Dining"))).toBe(5);
  });

  it("categories plus outsideCategories are spending, in every month (random shares, paybacks, groups)", () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let k = 0; k < 300; k++) {
      const rows: Txn[] = [];
      for (let i = 0; i < 30; i++) {
        const payback = rnd() < 0.2;
        const amount = Math.round((rnd() * 80 + 0.01) * 100) / 100;
        rows.push(spend(`r${i}`, payback ? amount / 2 : -amount, [1, 0.5, 1 / 3, 0.25, 0.7][Math.floor(rnd() * 5)]!, payback && rnd() < 0.5 ? "Refunds" : ["A", "B", "C"][i % 3]!, { group: rnd() < 0.3 ? "g1" : null }));
      }
      const m = buildReport(rows).months[0]!;
      const cents = (n: number) => Math.round(n * 100);
      expect(m.byCategory.reduce((s, c) => s + cents(c.amount), 0) + cents(m.outsideCategories)).toBe(cents(m.spending));
      expect(cents(m.spending)).toBe(cents(m.grossSpending) - cents(m.reimbursements));
    }
  });

  it("shareCents shares whole cents by weight, never losing or adding one", () => {
    expect(shareCents(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(shareCents(-100, [1, 1, 1])).toEqual([-34, -33, -33]);
    expect(shareCents(5, [3, 1])).toEqual([4, 1]);
  });
});
