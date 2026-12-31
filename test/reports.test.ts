import { describe, expect, it } from "vitest";
import { DEMO_ACCOUNTS as ACC, demoSnapshots, demoTxns } from "../src/core/demo";
import type { BalanceRow, Snapshot } from "../src/core/balances";
import { neonStore } from "../src/core/db/neon-store";
import { loadWorth, makeMonthlyReport, monthlyReportCron } from "../src/core/db/reports";
import { buildMonthlyReport, forecastMonth, monthEnd, usualMonths, reportCsv } from "../src/core/monthly-report";
import { summarize } from "../src/core/balances";
import { worthSeries } from "../src/core/networth";
import { buildReport, type Txn } from "../src/core/report";
import { addDays, addMonth } from "../src/core/util";
import { nextChargeFrom, summarizeSubscriptions, type RecurringLike } from "../src/core/subscriptions";
import type { LedgerRow } from "../src/core/types";
import { testDb } from "./helpers/pglite";
import { line, txn } from "./helpers/rows";

const rec = (merchant: string, extra: Partial<RecurringLike> = {}): RecurringLike => ({
  id: `r-${merchant}`,
  merchant,
  name: merchant,
  amount: 0,
  amountSeen: null,
  category: "Subscriptions",
  lastDate: null,
  nextDate: null,
  hits: 3,
  status: "active",
  ...extra,
});

describe("subscriptions", () => {
  const rows = [
    txn("g1", "2026-08-03", -4.99, "Google One"),
    txn("g2", "2026-09-03", -4.99, "Google One"),
    txn("g3", "2026-10-03", -5.99, "Google One"),
    txn("g4", "2026-11-03", -5.99, "Google One"),
    // Joint account phone bill: half is yours.
    txn("m1", "2026-09-19", -26, "PTL*Phone Co", { account: "Our Home", share: 0.5 }),
    txn("m2", "2026-10-19", -26, "PTL*Phone Co", { account: "Our Home", share: 0.5 }),
    txn("m3", "2026-11-19", -26, "PTL*Phone Co", { account: "Our Home", share: 0.5 }),
    // Stopped after August.
    txn("n1", "2026-06-10", -10.99, "Netflix"),
    txn("n2", "2026-07-10", -10.99, "Netflix"),
    txn("n3", "2026-08-10", -10.99, "Netflix"),
  ];
  const recurring = [rec("google one"), rec("phone co", { status: "suggested" }), rec("netflix"), rec("dropped", { status: "dismissed" })];
  const s = summarizeSubscriptions(recurring, rows, "2026-11-30");

  it("costs are your share, prices are the shop's", () => {
    const telco = s.items.find((x) => x.merchant === "phone co")!;
    expect(telco.monthly).toBe(13);
    expect(telco.price).toBe(26);
    expect(telco.share).toBe(0.5);
    expect(telco.yearly).toBe(156);
    expect(telco.nextDate).toBe("2026-12-19");
  });

  it("reports a small rise of a price that never moved, not the wobble of a phone bill", () => {
    const pay = (name: string, prices: number[]) => prices.map((p, i) => txn(`${name}${i}`, `2026-0${i + 4}-18`, -p, name));
    const changes = (prices: number[]) => summarizeSubscriptions([rec("home", { amount: prices.at(-1)! })], pay("Home", prices), "2026-08-30").priceChanges.map((p) => [p.from, p.to]);
    expect(changes([1400, 1400, 1400, 1425])).toEqual([[1400, 1425]]);
    expect(changes([22, 22.28, 22, 22.45, 22.11])).toEqual([]);
  });

  it("keeps price history and lists recent rises", () => {
    const g = s.items.find((x) => x.merchant === "google one")!;
    expect(g.priceChanges).toEqual([{ date: "2026-10-03", from: 4.99, to: 5.99 }]);
    expect(s.priceChanges[0]).toMatchObject({ name: "Google One", from: 4.99, to: 5.99 });
    expect(g.last12).toBeCloseTo(4.99 * 2 + 5.99 * 2, 2);
  });

  it("marks a payment with no charge for 45+ days as quiet and leaves it out of totals", () => {
    expect(s.quiet.map((q) => q.merchant)).toEqual(["netflix"]);
    expect(s.items.some((x) => x.merchant === "dropped")).toBe(false);
    expect(s.monthlyTotal).toBe(18.99);
    expect(s.yearlyTotal).toBe(227.88);
  });

  it("lists upcoming charges in date order", () => {
    expect(s.upcoming.map((u) => `${u.date} ${u.name}`)).toEqual(["2026-12-03 Google One", "2026-12-19 phone co", "2027-01-03 Google One", "2027-01-19 phone co"]);
  });

  it("steps months safely and keeps a late charge due for a week", () => {
    expect(addMonth("2026-01-31")).toBe("2026-02-28");
    expect(addMonth("2026-03-15", -12)).toBe("2025-03-15");
    expect(nextChargeFrom("2026-10-28", "2026-12-02")).toBe("2026-11-28");
    expect(nextChargeFrom("2026-10-20", "2026-12-02")).toBe("2026-12-20");
    // February has no 31st; March does.
    expect(nextChargeFrom("2027-01-31", "2027-03-15")).toBe("2027-03-31");
  });

});

describe("net worth", () => {
  const snap = (account: Snapshot["account"], date: string, balance: number): Snapshot => ({ id: `${account}-${date}`, account, date, balance, currency: "EUR", source: "Manual", expected: null, gap: null, note: "", created: `${date}T12:00:00Z` });
  const row = (date: string, amount: number, account = "Business"): BalanceRow => ({ date, account, name: "x", amount, currency: "EUR", fee: 0, importId: `${account}|${date}|${amount}`, kind: "Spend", bankNotes: "", amountHome: amount });
  const snaps = [snap("Business", "2026-11-10", 1000), snap("Our Home", "2026-11-01", 400)];
  const rows = [row("2026-11-05", -100), row("2026-11-12", -50), row("2026-11-03", -200, "Our Home")];

  it("goes forward from a check and back before the first one", () => {
    const business = snaps.filter((s) => s.account === "Business");
    const on = (d: string) => worthSeries(business, rows, { EUR: 1 }, d, d, ACC)[0]!.total;
    expect([on("2026-11-12"), on("2026-11-04"), on("2026-11-05")]).toEqual([950, 1100, 1000]);
  });

  it("adds your share per day and says which days are estimated", () => {
    const pts = worthSeries(snaps, rows, { EUR: 1 }, "2026-11-09", "2026-11-11", ACC);
    // Business 1000 + half of the joint account (200 since the 3rd). Business was first checked on the 10th.
    expect(pts.map((p) => [p.total, p.source])).toEqual([
      [1100, "estimated"],
      [1100, "known"],
      [1100, "known"],
    ]);
  });
});

describe("forecast and monthly report", () => {
  /** `n` shop payments of `each` from the 1st on: everyday spending. */
  const weekly = (id: string, month: string, each: number, n: number) =>
    Array.from({ length: n }, (_, i) => txn(`${id}-${i}`, `${month}-${String(1 + (i % 14)).padStart(2, "0")}`, -each, "Shop", { category: "Groceries" }));
  // Sept and Oct: 600 spent each (29.50 twenty times, and a subscription of 10). November so far: 500 by the 15th.
  const rows: Txn[] = [
    txn("s9", "2026-09-01", 2000, "Salary", { kind: "Earn", account: "Business" }),
    ...weekly("a9", "2026-09", 29.5, 20),
    txn("p9", "2026-09-20", -10, "Spotify", { category: "Subscriptions" }),
    txn("s10", "2026-10-01", 2000, "Salary", { kind: "Earn", account: "Business" }),
    ...weekly("a10", "2026-10", 29.5, 20),
    txn("p10", "2026-10-20", -10, "Spotify", { category: "Subscriptions" }),
    txn("s11", "2026-11-01", 2000, "Salary", { kind: "Earn", account: "Business" }),
    ...weekly("a11", "2026-11", 25, 12),
    txn("h11", "2026-11-08", -250, "Summer house power", { category: "Summer House", account: "Travel Money" }),
    txn("r11", "2026-11-09", 50, "Friend paid back", { kind: "Spend", category: "Groceries" }),
  ];
  const subs = summarizeSubscriptions([rec("spotify")], rows, "2026-11-15").items;

  it("forecast = so far + subscriptions still due + everyday pace for the days left", () => {
    const months = buildReport(rows).months;
    const f = forecastMonth(rows, months, subs, "2026-11", "2026-11-15")!;
    expect(f.soFar).toBe(500);
    expect(f.fixedLeftItems).toEqual([{ name: "Spotify", date: "2026-11-20", amount: 10 }]);
    // usual everyday 590/30 a day, this month 300/15 a day (the 250 at once is a one-off), halfway: 15 days × the mean.
    const pace = 0.5 * (300 / 15) + 0.5 * (590 / 30);
    expect(f.variableLeft).toBeCloseTo(pace * 15, 1);
    expect(f.forecast).toBeCloseTo(500 + 10 + pace * 15, 1);
    expect(forecastMonth(rows, months, subs, "2026-10", "2026-11-15")).toBeNull();
  });

  it("a fixed cost, a trip or money kept apart doesn't set the everyday pace", () => {
    const extra = [
      txn("t1", "2026-11-03", -20, "Museum", { category: "Travel", trip: "Weekend" }),
      txn("f1", "2026-11-03", -20, "Summer house", { category: "Summer House" }),
      txn("p11", "2026-11-10", -10, "Spotify", { category: "Subscriptions" }),
    ];
    const all = [...rows, ...extra];
    const paid = summarizeSubscriptions([rec("spotify")], all, "2026-11-15").items;
    const f = forecastMonth(all, buildReport(all).months, paid, "2026-11", "2026-11-15", { apart: ["Summer House"], everyday: [] })!;
    expect(f.fixedLeftItems).toEqual([]);
    expect(f.variableLeft).toBeCloseTo((0.5 * (300 / 15) + 0.5 * (590 / 30)) * 15, 1);
  });

  it("months without any money in them don't pull the usual down", () => {
    const quiet = [txn("x", "2026-08-02", 5, "Old", { kind: "Move", to: "" })];
    const months = buildReport([...rows, ...quiet]).months;
    expect(usualMonths(months, "2026-11").map((m) => m.month)).toEqual(["2026-09", "2026-10"]);
  });

  it("a yearly payment that stopped is told in exactly one month, whatever day it was last paid", () => {
    const months = Array.from({ length: 18 }, (_, i) => addMonth("2025-12-01", i).slice(0, 7));
    const told = (last: string) =>
      months.filter((month) => {
        const paid = [txn("a", addMonth(last, -12), -60, "Domain"), txn("b", last, -60, "Domain")];
        const { items } = summarizeSubscriptions([rec("domain", { every: "year", amount: 60 })], paid, monthEnd(month));
        return buildMonthlyReport({ month, rows: paid, subscriptions: items, netWorth: null, today: "2027-12-01" }).subscriptions.stopped.length;
      });
    const days = Array.from({ length: 365 }, (_, i) => addDays("2025-01-01", i));
    expect(days.filter((d) => told(d).length !== 1)).toEqual([]);
  });

  it("tells the month against your usual, with net costs", () => {
    const r = buildMonthlyReport({ month: "2026-11", rows, subscriptions: subs, netWorth: { start: 1000, end: 2200 }, today: "2026-12-01", know: { tags: { apart: ["Summer House"], everyday: [] }, accounts: ACC } });
    expect(r.complete).toBe(true);
    expect(r.totals).toMatchObject({ income: 2000, spending: 500, reimbursements: 50, kept: 1500, apart: 250, keptRate: 0.75 });
    expect(r.usual).toMatchObject({ months: 2, spending: 600 });
    expect(r.categories.find((c) => c.category === "Groceries")).toMatchObject({ amount: 250, usual: 590, change: -340 });
    expect(r.apart).toEqual({ label: "Summer House", categories: ["Summer House"] });
    expect(r.subscriptions.stopped).toEqual([]);
    expect(r.netWorth).toEqual({ start: 1000, end: 2200, change: 1200, flow: null, checks: null });
    expect(r.story[0]).toBe("You spent €500, €100 less than your usual €600 (17%).");
    expect(r.story.join(" ")).toContain("Summer House: €250.");
    const csv = reportCsv(r);
    expect(csv).toContain("Spending (your net cost),500,600");
    expect(csv).toContain("Summer House,250,0,250");
  });
});

describe("on Neon (PGlite)", () => {
  const lrow = (importId: string, date: string, amount: number, name: string, extra: Partial<LedgerRow> = {}) => line(importId, date, amount, { name, account: "Business", category: "Subscriptions", ...extra });

  it("loads the net worth curve, and saves the month's report on the 1st", async () => {
    const db = await testDb();
    const store = neonStore(db, { fetch: (async () => new Response("{}", { status: 500 })) as any });
    await store.import([
      lrow("a", "2026-09-03", -9.99, "Spotify P1"),
      lrow("b", "2026-10-03", -9.99, "Spotify P2"),
      lrow("c", "2026-11-03", -11.99, "Spotify P3"),
      lrow("d", "2026-11-01", 2500, "Palkka", { kind: "Earn", category: "Salary" }),
    ]);
    await db.query(`insert into things (type, key, name, data) values ('merchant', 'spotify', 'Spotify', '{"recurring": {"amount": 11.99, "amountSeen": 9.99, "status": "active", "lastDate": "2026-11-03"}}')`);
    await db.query(`insert into facts (type, source, account, date, amount, currency) values ('balance', 'Manual', 'Business', '2026-11-10', 3000, 'EUR')`);

    const subs = await store.recurring.summary("2026-11-30");
    expect(subs.items[0]).toMatchObject({ name: "Spotify", monthly: 11.99, nextDate: "2026-12-03" });
    expect(subs.priceChanges).toHaveLength(1);

    const { points, knownFrom } = await loadWorth(store, "2026-10-31", "2026-11-30");
    expect(knownFrom).toBe("2026-11-10");
    // Before the salary on 1 Nov and the Spotify charge on 3 Nov, there was 3000 - 2500 + 11.99.
    expect(points[0]).toEqual({ date: "2026-10-31", total: 511.99, source: "estimated", flow: 0 });
    expect(points.at(-1)).toEqual({ date: "2026-11-30", total: 3000, source: "known", flow: 0 });

    const live = await makeMonthlyReport(store, "2026-11", new Date("2026-11-30T12:00:00Z"));
    expect(live.complete).toBe(false);
    expect(live.subscriptions.priceChanges).toEqual([{ name: "Spotify", date: "2026-11-03", from: 9.99, to: 11.99 }]);

    const res = await monthlyReportCron(store, new Date("2026-12-01T03:00:00Z"));
    expect(res.month).toBe("2026-11");
    const [{ data: r }] = await db.query("select data from monthly_reports where month = $1", ["2026-11"]);
    expect(r.complete).toBe(true);
    expect(r.totals.income).toBe(2500);
    expect(r.netWorth).toEqual({ start: 511.99, end: 3000, change: 2488.01, flow: 2488.01, checks: 0 });
  });

  it("moves past days when you say later where a transfer went", async () => {
    const store = neonStore(await testDb());
    await store.accounts.save({ name: "Rainy Day", balance: true });
    for (const [account, balance] of [["Business", 900], ["Rainy Day", 100]] as const) await store.balances.addSnapshot({ account, balance, date: "2026-11-01", expected: null, gap: null });
    await store.import([lrow("m", "2026-11-05", -600, "To the fund", { kind: "Spend", account: "Business" })]);
    const at = async () => (await loadWorth(store, "2026-11-05", "2026-11-06")).points.map((p) => p.total);
    expect(await at()).toEqual([400, 400]);
    const [row] = await store.rows.list();
    await store.rows.update(row!.id, { kind: "Move", to: "Rainy Day" });
    expect(await at()).toEqual([1000, 1000]);
    expect((await store.balances.summary("2026-11-06")).summary.netWorthHome).toBe(1000);
  });

  it("takes money put straight from savings into someone's pocket off once, whenever you check the savings", async () => {
    // The test user's savings rule: "savings vault" is Rainy Day.
    const store = neonStore(await testDb());
    await store.accounts.save({ name: "Revolut", balance: true, source: "statement", pockets: ["Kitty"] });
    const savings = async () => (await store.balances.summary("2026-11-20")).summary.accounts.find((a) => a.account === "Rainy Day")!.balance;
    await store.balances.addSnapshot({ account: "Rainy Day", balance: 1000, date: "2026-11-01" });
    await store.import([lrow("k", "2026-11-08", 80, "From Savings Vault", { account: "Revolut", notes: "Revolut Kitty" })]);
    expect(await savings()).toBe(920);
    // The real balance, typed in later, has the 80 off already.
    const check = await store.balances.addSnapshot({ account: "Rainy Day", balance: 925, date: "2026-11-15" });
    expect([check.gap, await savings()]).toEqual([5, 925]);
  });

  it("counts money moved into a fund in another currency in the report's net worth", async () => {
    const store = neonStore(await testDb());
    const rates = (async () => Response.json({ rates: { USD: 2 }, date: "2026-11-30" })) as unknown as typeof fetch;
    await store.accounts.save({ name: "Dollar Fund", currency: "USD", balance: true });
    for (const [account, balance] of [["Business", 500], ["Dollar Fund", 100]] as const) await store.balances.addSnapshot({ account, balance, date: "2026-11-01", expected: null, gap: null });
    await store.import([lrow("m", "2026-11-05", -40, "To the fund", { kind: "Move", to: "Dollar Fund", account: "Business" })]);
    const { netWorth } = await makeMonthlyReport(store, "2026-11", new Date("2026-12-02T12:00:00Z"), rates);
    expect(netWorth).toEqual({ start: 550, end: 550, change: 0, flow: 0, checks: 0 });
  });
});

describe("net worth series matches the Accounts page's math", () => {
  it("agrees with the summary on every day since each account's first check", async () => {
    const snaps = demoSnapshots();
    const rows: BalanceRow[] = demoTxns().map((t) => ({ date: t.date, account: t.account, name: t.name, amount: t.amountHome ?? 0, currency: "EUR", fee: 0, importId: t.id, kind: t.kind, bankNotes: t.notes, amountHome: t.amountHome }));
    const first = [...new Set(snaps.map((s) => s.account))].map((a) => snaps.filter((s) => s.account === a).map((s) => s.date).sort()[0]!).sort().at(-1)!;
    const pts = worthSeries(snaps, rows, { EUR: 1 }, first, "2026-11-30", ACC);
    expect(pts.length).toBeGreaterThan(5);
    for (const p of pts) expect(p.total).toBeCloseTo(summarize(snaps.filter((s) => s.date <= p.date), rows, { EUR: 1 }, null, p.date, ACC).netWorthHome, 2);
  });
});
