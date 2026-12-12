import { describe, expect, it } from "vitest";
import { DEMO_ACCOUNTS as ACC } from "../src/core/demo";
import type { BalanceRow, Snapshot } from "../src/core/balances";
import { neonStore } from "../src/core/db/neon-store";
import { getMonthlyReport, loadSubscriptions, loadWorth, makeMonthlyReport, monthlyReportCron, recordNetWorth } from "../src/core/db/reports";
import { buildMonthlyReport, forecastMonth, reportCsv } from "../src/core/monthly-report";
import { balanceOn, monthEnds, worthSeries } from "../src/core/networth";
import { buildReport, type Txn } from "../src/core/report";
import { addMonth } from "../src/core/util";
import { nextChargeFrom, summarizeSubscriptions, type RecurringLike } from "../src/core/subscriptions";
import type { LedgerRow } from "../src/core/types";
import { testDb } from "./helpers/pglite";

const txn = (id: string, date: string, amountEur: number, name: string, extra: Partial<Txn> = {}): Txn => ({
  id,
  date,
  name,
  account: "Revolut",
  amountEur,
  kind: "Spend",
  category: null,
  share: 1,
  needsReview: false,
  notes: "",
  matched: false,
  ...extra,
});
const rec = (merchant: string, extra: Partial<RecurringLike> = {}): RecurringLike => ({
  id: `r-${merchant}`,
  merchant,
  name: merchant,
  amount: 0,
  amountSeen: null,
  category: "Subscriptions & Tech",
  lastDate: null,
  nextDate: null,
  hits: 3,
  status: "active",
  ...extra,
});

describe("subscriptions", () => {
  const rows = [
    txn("g1", "2026-08-03", -5.79, "Google One"),
    txn("g2", "2026-09-03", -5.79, "Google One"),
    txn("g3", "2026-10-03", -6.99, "Google One"),
    txn("g4", "2026-11-03", -6.99, "Google One"),
    // Joint account phone bill: half is yours.
    txn("m1", "2026-09-19", -22, "PTL*Moi Mobiili", { account: "Revolut Joint", share: 0.5 }),
    txn("m2", "2026-10-19", -22, "PTL*Moi Mobiili", { account: "Revolut Joint", share: 0.5 }),
    txn("m3", "2026-11-19", -22, "PTL*Moi Mobiili", { account: "Revolut Joint", share: 0.5 }),
    // Stopped after August.
    txn("n1", "2026-06-10", -10.99, "Netflix"),
    txn("n2", "2026-07-10", -10.99, "Netflix"),
    txn("n3", "2026-08-10", -10.99, "Netflix"),
  ];
  const recurring = [rec("google one"), rec("moi mobiili", { status: "suggested" }), rec("netflix"), rec("dropped", { status: "dismissed" })];
  const s = summarizeSubscriptions(recurring, rows, "2026-11-30");

  it("costs are your share, prices are the shop's", () => {
    const moi = s.items.find((x) => x.merchant === "moi mobiili")!;
    expect(moi.monthly).toBe(11);
    expect(moi.price).toBe(22);
    expect(moi.share).toBe(0.5);
    expect(moi.yearly).toBe(132);
    expect(moi.nextDate).toBe("2026-12-19");
  });

  it("keeps price history and lists recent rises", () => {
    const g = s.items.find((x) => x.merchant === "google one")!;
    expect(g.priceChanges).toEqual([{ date: "2026-10-03", from: 5.79, to: 6.99 }]);
    expect(s.priceChanges[0]).toMatchObject({ name: "Google One", from: 5.79, to: 6.99 });
    expect(g.last12).toBeCloseTo(5.79 * 2 + 6.99 * 2, 2);
  });

  it("marks a payment with no charge for 45+ days as quiet and leaves it out of totals", () => {
    expect(s.quiet.map((q) => q.merchant)).toEqual(["netflix"]);
    expect(s.items.some((x) => x.merchant === "dropped")).toBe(false);
    expect(s.monthlyTotal).toBe(17.99);
    expect(s.yearlyTotal).toBe(215.88);
    expect(s.confirmedMonthly).toBe(6.99);
  });

  it("lists upcoming charges in date order", () => {
    expect(s.upcoming.map((u) => `${u.date} ${u.name}`)).toEqual(["2026-12-03 Google One", "2026-12-19 moi mobiili", "2027-01-03 Google One", "2027-01-19 moi mobiili"]);
  });

  it("steps months safely and keeps a late charge due for a week", () => {
    expect(addMonth("2026-01-31")).toBe("2026-02-28");
    expect(addMonth("2026-03-15", -12)).toBe("2025-03-15");
    expect(nextChargeFrom("2026-10-28", "2026-12-02")).toBe("2026-11-28");
    expect(nextChargeFrom("2026-10-20", "2026-12-02")).toBe("2026-12-20");
  });

});

describe("net worth", () => {
  const snap = (account: Snapshot["account"], date: string, balance: number): Snapshot => ({ id: `${account}-${date}`, account, date, balance, currency: "EUR", source: "Manual", expected: null, gap: null, note: "", created: `${date}T12:00:00Z` });
  const row = (date: string, amount: number, account = "S-Pankki"): BalanceRow => ({ date, account, name: "x", amount, currency: "EUR", fee: 0, importId: `${account}|${date}|${amount}`, kind: "Spend", notes: "", amountEur: amount });
  const snaps = [snap("S-Pankki", "2026-11-10", 1000), snap("Revolut Joint", "2026-11-01", 400)];
  const rows = [row("2026-11-05", -100), row("2026-11-12", -50), row("2026-11-03", -200, "Revolut Joint")];

  it("goes forward from a check and back before the first one", () => {
    expect(balanceOn(snaps, rows, "S-Pankki", "2026-11-12", ACC)).toBe(950);
    expect(balanceOn(snaps, rows, "S-Pankki", "2026-11-04", ACC)).toBe(1100);
    expect(balanceOn(snaps, rows, "S-Pankki", "2026-11-05", ACC)).toBe(1000);
    expect(balanceOn(snaps, rows, "Nordnet", "2026-11-05", ACC)).toBeNull();
  });

  it("adds your share per day and prefers recorded days", () => {
    const pts = worthSeries(snaps, rows, {}, "2026-11-02", "2026-11-04", ACC, [{ date: "2026-11-04", total: 1234 }]);
    // S-Pankki 1100 + half of the joint account (400, then 200 after the 3rd).
    expect(pts.map((p) => [p.total, p.source])).toEqual([
      [1300, "rebuilt"],
      [1200, "rebuilt"],
      [1234, "recorded"],
    ]);
    expect(monthEnds(pts)).toEqual([{ month: "2026-11", date: "2026-11-04", value: 1234, source: "recorded" }]);
  });
});

describe("forecast and monthly report", () => {
  // Sept and Oct: 600 spent each, 10 of it a subscription. November so far: 300 by the 15th.
  const rows: Txn[] = [
    txn("s9", "2026-09-01", 2000, "Salary", { kind: "Earn", account: "S-Pankki" }),
    txn("a9", "2026-09-05", -590, "Shop", { category: "Groceries & Food" }),
    txn("p9", "2026-09-20", -10, "Spotify", { category: "Subscriptions & Tech" }),
    txn("s10", "2026-10-01", 2000, "Salary", { kind: "Earn", account: "S-Pankki" }),
    txn("a10", "2026-10-05", -590, "Shop", { category: "Groceries & Food" }),
    txn("p10", "2026-10-20", -10, "Spotify", { category: "Subscriptions & Tech" }),
    txn("s11", "2026-11-01", 2000, "Salary", { kind: "Earn", account: "S-Pankki" }),
    txn("a11", "2026-11-05", -300, "Shop", { category: "Groceries & Food" }),
    txn("h11", "2026-11-08", -250, "Sent to family", { category: "Sent home", account: "Wise" }),
    txn("r11", "2026-11-09", 50, "Friend paid back", { kind: "Spend", category: "Groceries & Food" }),
  ];
  const subs = summarizeSubscriptions([rec("spotify")], rows, "2026-11-15").items;

  it("forecast = so far + subscriptions still due + everyday pace for the days left", () => {
    const months = buildReport(rows).months;
    const f = forecastMonth(rows, months, subs, "2026-11", "2026-11-15")!;
    expect(f.soFar).toBe(500);
    expect(f.fixedLeftItems).toEqual([{ name: "Spotify", date: "2026-11-20", amount: 10 }]);
    // usual everyday 590/30 a day, this month 500/15 a day, halfway: 15 days × the mean.
    const pace = 0.5 * (500 / 15) + 0.5 * (590 / 30);
    expect(f.variableLeft).toBeCloseTo(pace * 15, 1);
    expect(f.forecast).toBeCloseTo(500 + 10 + pace * 15, 1);
    expect(forecastMonth(rows, months, subs, "2026-10", "2026-11-15")).toBeNull();
  });

  it("tells the month against your usual, with net costs", () => {
    const r = buildMonthlyReport({ month: "2026-11", rows, subscriptions: subs, netWorth: { start: 1000, end: 2200 }, now: new Date("2026-12-01T03:00:00Z"), know: { tags: { apart: ["Sent home"], everyday: [] }, accounts: ACC } });
    expect(r.complete).toBe(true);
    expect(r.totals).toMatchObject({ income: 2000, spending: 500, reimbursements: 50, net: 1500, apart: 250, keptRate: 0.75 });
    expect(r.usual).toMatchObject({ months: 2, spending: 600 });
    expect(r.categories.find((c) => c.category === "Groceries & Food")).toMatchObject({ amount: 250, usual: 590, change: -340 });
    expect(r.apart).toMatchObject({ label: "Sent home", total: 250, count: 1, yearToDate: 250 });
    expect(r.subscriptions.stopped).toEqual([]);
    expect(r.netWorth).toEqual({ start: 1000, end: 2200, change: 1200 });
    expect(r.story[0]).toBe("You spent €500, €100 less than your usual €600 (17%).");
    expect(r.story.join(" ")).toContain("Sent home: €250.");
    const csv = reportCsv(r);
    expect(csv).toContain("Spending (your net cost),500,600");
    expect(csv).toContain("Sent home,250,0,250");
  });
});

describe("on Neon (PGlite)", () => {
  const lrow = (importId: string, date: string, amount: number, name: string, extra: Partial<LedgerRow> = {}): LedgerRow => ({
    importId,
    account: "S-Pankki",
    date,
    name,
    amount,
    currency: "EUR",
    amountEur: amount,
    fee: 0,
    bankType: "Card Payment",
    kind: "Spend",
    category: "Subscriptions & Tech",
    share: 1,
    needsReview: false,
    ...extra,
  });

  it("records net worth, loads the curve, and saves the month's report on the 1st", async () => {
    const db = await testDb();
    const store = neonStore(db, { fetch: (async () => new Response("{}", { status: 500 })) as any });
    await store.importRows([
      lrow("a", "2026-09-03", -9.99, "Spotify P1"),
      lrow("b", "2026-10-03", -9.99, "Spotify P2"),
      lrow("c", "2026-11-03", -11.99, "Spotify P3"),
      lrow("d", "2026-11-01", 2500, "Palkka", { kind: "Earn", category: "Salary" }),
    ]);
    await db.query(`insert into things (type, key, name, data) values ('merchant', 'spotify', 'Spotify', '{"recurring": {"amount": 11.99, "amountSeen": 9.99, "status": "active", "lastDate": "2026-11-03"}}')`);
    await db.query(`insert into facts (type, source, account, date, amount, currency) values ('balance', 'Manual', 'S-Pankki', '2026-11-10', 3000, 'EUR')`);

    const subs = await loadSubscriptions(store, "2026-11-30");
    expect(subs.items[0]).toMatchObject({ name: "Spotify", monthly: 11.99, nextDate: "2026-12-03" });
    expect(subs.priceChanges).toHaveLength(1);

    const saved = await recordNetWorth(store, "2026-11-30");
    expect(saved.total).toBe(3000);
    const { points, recordedFrom } = await loadWorth(store, "2026-10-31", "2026-11-30");
    expect(recordedFrom).toBe("2026-11-30");
    // Before the salary on 1 Nov and the Spotify charge on 3 Nov, there was 3000 - 2500 + 11.99.
    expect(points[0]).toEqual({ date: "2026-10-31", total: 511.99, source: "rebuilt" });
    expect(points.at(-1)).toEqual({ date: "2026-11-30", total: 3000, source: "recorded" });

    const live = await makeMonthlyReport(store, "2026-11", new Date("2026-11-30T12:00:00Z"));
    expect(live.complete).toBe(false);
    expect(live.subscriptions.priceChanges).toEqual([{ name: "Spotify", date: "2026-11-03", from: 9.99, to: 11.99 }]);

    const res = await monthlyReportCron(store, new Date("2026-12-01T03:00:00Z"));
    expect(res.month).toBe("2026-11");
    const r = (await getMonthlyReport(store, "2026-11"))!;
    expect(r.complete).toBe(true);
    expect(r.totals.income).toBe(2500);
    expect(r.netWorth).toEqual({ start: 511.99, end: 3000, change: 2488.01 });
    // A fresh PGlite with every migration plus a month of reports: ~1.5 s here, past 5 s on a busy CI runner.
  }, 20_000);
});

describe("before migration 0004", () => {
  it("reads missing tables as empty", async () => {
    const db = await testDb();
    await db.root.query("drop table net_worth_daily");
    await db.root.query("drop table monthly_reports");
    const store = neonStore(db, { fetch: (async () => new Response("{}", { status: 500 })) as any });
    expect(await getMonthlyReport(store, "2026-11")).toBeNull();
    expect((await loadWorth(store, "2026-11-01", "2026-11-03")).points).toHaveLength(3);
  });
});

describe("net worth series matches day-by-day math", () => {
  it("agrees with worthOn on every day", async () => {
    const { worthOn } = await import("../src/core/networth");
    const { demoSnapshots, demoTxns } = await import("../src/core/demo");
    const snaps = demoSnapshots();
    const rows: BalanceRow[] = demoTxns().map((t) => ({ date: t.date, account: t.account, name: t.name, amount: t.amountEur ?? 0, currency: "EUR", fee: 0, importId: t.id, kind: t.kind, notes: t.notes, amountEur: t.amountEur }));
    const pts = worthSeries(snaps, rows, {}, "2026-06-01", "2026-11-30", ACC);
    for (const p of pts) expect(p.total).toBeCloseTo(worthOn(snaps, rows, {}, p.date, ACC).total, 2);
  });
});
