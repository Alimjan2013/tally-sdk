import { describe, expect, it } from "vitest";
import { DEMO_ACCOUNTS as ACC } from "../src/core/demo";
import { checkBalances, checkBankAccounts, checkConnections, checkConversions, describe as describeAlert, listAlerts, recordJob, saveFound, setAlertStatus } from "../src/core/alerts";
import type { BalanceRow, Snapshot } from "../src/core/balances";
import type { Fact } from "../src/core/project";
import { testDb } from "./helpers/pglite";

const snap = (id: string, account: string, date: string, balance: number, source: Snapshot["source"] = "Statement"): Snapshot =>
  ({ id, account, date, balance, currency: "EUR", source, expected: null, gap: null, note: "", created: `${date}T05:00:00Z` }) as Snapshot;
const row = (date: string, amount: number, account = "Revolut", name = "Shop"): BalanceRow => ({ date, account, name, amount, currency: "EUR", fee: 0, importId: `${account}|${date}|${amount}`, kind: "Spend", notes: "", amountHome: amount });

const TODAY = "2026-11-30";
const fresh = (acc: string) => snap(`f-${acc}`, acc, "2026-11-29", 100, "Manual");
// Every other account has a recent balance, so only what a test sets up is found.
const others = (except: string) =>
  ["S-Pankki", "Revolut", "Revolut Savings", "Revolut Invest", "Revolut Joint", "Wise", "Danske", "Nordnet"].filter((a) => a !== except).map(fresh);

describe("checkBalances", () => {
  it("finds a statement balance that doesn't match the one before plus the rows between", () => {
    const snaps = [...others("Revolut"), snap("a", "Revolut", "2026-11-20", 500), snap("b", "Revolut", "2026-11-25", 430)];
    const rows = [row("2026-11-21", -40), row("2026-11-24", -20)];
    const found = checkBalances(snaps, rows, TODAY, ACC);
    expect(found).toEqual([
      { kind: "balance_gap", subject: "Revolut", ref: "b", detail: { date: "2026-11-25", from: "2026-11-20", fromBalance: 500, rows: 2, expected: 440, reported: 430, gap: -10, currency: "EUR" } },
    ]);
    expect(describeAlert(found[0]).title).toBe("Revolut is off by −€10.00");
    // The missing row arrives: the gap is gone.
    expect(checkBalances(snaps, [...rows, row("2026-11-23", -10)], TODAY, ACC)).toEqual([]);
  });

  it("ignores a balance read early in the day when the next statement balance adds up", () => {
    // Read at midday: the evening transfer wasn't booked yet. The next day's balance includes it.
    const snaps = [...others("Revolut"), snap("a", "Revolut", "2026-11-20", 500), snap("b", "Revolut", "2026-11-25", 500), snap("c", "Revolut", "2026-11-26", 400)];
    const rows = [row("2026-11-25", -100)];
    expect(checkBalances(snaps, rows, TODAY, ACC)).toEqual([]);
    // Without a later balance that settles it, it is still a gap.
    expect(checkBalances(snaps.filter((s) => s.id !== "c"), rows, TODAY, ACC).map((f) => f.ref)).toEqual(["b"]);
    // And the balance after the early one isn't blamed for it.
    expect(checkBalances(snaps.filter((s) => s.id !== "b"), rows, TODAY, ACC)).toEqual([]);
  });

  it("waits two days before checking a balance, and ignores cents", () => {
    const snaps = [...others("Revolut"), snap("a", "Revolut", "2026-11-20", 500), snap("b", "Revolut", "2026-11-29", 430)];
    expect(checkBalances(snaps, [], TODAY, ACC)).toEqual([]);
    const s2 = [...others("Revolut"), snap("a", "Revolut", "2026-11-20", 500), snap("b", "Revolut", "2026-11-25", 499.5)];
    expect(checkBalances(s2, [], TODAY, ACC)).toEqual([]);
  });

  it("gives savings and investment accounts room for interest and markets", () => {
    const snaps = [...others("Danske"), snap("a", "Danske", "2026-11-01", 5000), snap("b", "Danske", "2026-11-25", 5020)];
    expect(checkBalances(snaps, [], TODAY, ACC)).toEqual([]);
  });

  it("finds a cash account below zero and accounts with no balance for weeks", () => {
    const snaps = [...others("S-Pankki").filter((s) => s.account !== "Nordnet"), snap("s", "S-Pankki", "2026-11-28", 30, "Manual"), snap("n", "Nordnet", "2026-10-01", 2992, "Manual")];
    const found = checkBalances(snaps, [row("2026-11-29", -50, "S-Pankki")], TODAY, ACC);
    expect(found.map((f) => [f.kind, f.subject, f.ref])).toEqual([
      ["balance_negative", "S-Pankki", "s"],
      ["balance_stale", "Nordnet", "n"],
    ]);
  });
});

describe("missing lines", () => {
  const conn = { id: "c", bank: "Wise", status: "active", validUntil: null, lastError: null, lastSyncAt: null };
  const acc = (currency: string, ledgerAccount: string | null) => ({ uid: `u-${currency}`, iban: `GB-${currency}`, name: "Robin", currency, ledgerAccount });

  it("asks about a connected account whose lines don't come in, keyed by IBAN", () => {
    const found = checkBankAccounts([{ ...conn, accounts: [acc("EUR", "Wise"), acc("CNY", null)] }, { ...conn, status: "revoked", accounts: [acc("USD", null)] }]);
    expect(found).toEqual([{ kind: "bank_rows_off", subject: "Wise CNY", ref: "GB-CNY", detail: { bank: "Wise", name: "Robin", currency: "CNY" } }]);
    expect(describeAlert(found[0]).title).toBe("Wise: the CNY account's lines don't come in");
  });

  const fact = (date: string, text: string, amount: number, currency = "EUR"): Fact => ({
    id: `${date}${text}`, type: "bank", source: "import", externalId: null, account: "Wise", date, amount: currency === "EUR" ? amount : null, currency: "EUR", created: "",
    data: { bankText: text, origAmount: amount, origCurrency: currency },
  });

  it("asks where money converted into a currency went when tally has no lines in it after that", () => {
    const facts = [
      fact("2026-11-22", "Converted 500.00 EUR to 3,641.72 CNY", -497.66),
      fact("2026-11-22", "Sent money to Robin", -3641.72, "CNY"),
      fact("2026-12-06", "BALANCE-1 Converted 300.00 EUR to 2,153.69 CNY (fee: 1.40 EUR)", -298.6),
    ];
    const found = checkConversions(facts, "2026-12-10");
    expect(found).toEqual([{ kind: "money_unseen", subject: "Wise CNY", ref: "Wise|CNY", detail: { account: "Wise", currency: "CNY", home: "EUR", eur: 298.6, count: 1, first: "2026-12-06", last: "2026-12-06" } }]);
    expect(describeAlert(found[0]).title).toBe("€298.60 went into CNY on Wise, and tally can't see where it went");
    // Once the CNY account's lines are in (here the receiving side of the conversion), nothing is asked.
    expect(checkConversions([...facts, fact("2026-12-06", "BALANCE-1 Converted 300.00 EUR to 2,153.69 CNY", 2153.69, "CNY")], "2026-12-10")).toEqual([]);
    // Older than the window: not asked about.
    expect(checkConversions(facts, "2027-03-01")).toEqual([]);
    // With SEK at home, a conversion out of SEK is what counts.
    const sek = { ...fact("2026-12-06", "Converted 3,000.00 SEK to 2,050.00 CNY", -3000), currency: "SEK", data: { bankText: "Converted 3,000.00 SEK to 2,050.00 CNY", origAmount: -3000, origCurrency: "SEK" } };
    const [asked] = checkConversions([sek], "2026-12-10", "SEK");
    expect(describeAlert(asked!).title).toMatch(/^kr\s3,000\.00 went into CNY on Wise/);
  });
});

describe("checkConnections", () => {
  it("reports failed syncs, ended consents and ones ending within a week", () => {
    const now = new Date("2026-11-30T04:00:00Z");
    const found = checkConnections(
      [
        { id: "1", bank: "S-Pankki", status: "active", validUntil: "2026-12-04T00:00:00Z", lastError: null, lastSyncAt: null },
        { id: "2", bank: "Danske Bank", status: "expired", validUntil: "2026-11-01T00:00:00Z", lastError: "401", lastSyncAt: null },
        { id: "3", bank: "Old", status: "revoked", validUntil: null, lastError: "x", lastSyncAt: null },
        { id: "4", bank: "Revolut", status: "active", validUntil: "2027-05-01T00:00:00Z", lastError: null, lastSyncAt: null },
      ],
      now,
    );
    expect(found.map((f) => [f.kind, f.subject])).toEqual([
      ["bank_expiring", "S-Pankki"],
      ["job_failed", "Bank sync · Danske Bank"],
    ]);
    expect(describeAlert(found[1]).title).toBe("Danske Bank needs a new consent");
  });
});

describe("alert storage", () => {
  it("opens, resolves when gone, and keeps a dismissed alert closed", async () => {
    const db = await testDb();
    const gap = { kind: "balance_gap" as const, subject: "Revolut", ref: "b", detail: { gap: -10 } };
    await saveFound(db, ["balance_gap"], [gap]);
    let open = await listAlerts(db);
    expect(open.map((a) => [a.subject, a.status, a.times])).toEqual([["Revolut", "open", 1]]);
    await saveFound(db, ["balance_gap"], [gap]);
    expect((await listAlerts(db))[0].times).toBe(2);
    await saveFound(db, ["balance_gap"], []);
    expect(await listAlerts(db)).toEqual([]);
    expect((await listAlerts(db, "all"))[0].status).toBe("resolved");
    // Back again, then "Seen it": found again later, it stays closed.
    await saveFound(db, ["balance_gap"], [gap]);
    open = await listAlerts(db);
    await setAlertStatus(db, open[0].id, "dismissed");
    await saveFound(db, ["balance_gap"], [gap]);
    expect(await listAlerts(db)).toEqual([]);
  });

  it("records a failing job and clears it on the next success", async () => {
    const db = await testDb();
    await expect(recordJob(db, "Judgment engine", async () => Promise.reject(new Error("OpenAI 500")))).rejects.toThrow("OpenAI 500");
    await expect(recordJob(db, "Monthly backup", async () => Promise.reject(new Error("no bucket")))).rejects.toThrow();
    let open = await listAlerts(db);
    expect(open.map((a) => [a.subject, a.text])).toEqual([
      ["Monthly backup", "no bucket"],
      ["Judgment engine", "OpenAI 500"],
    ]);
    expect(open[1].title).toBe("Judgment engine failed");
    expect(await recordJob(db, "Judgment engine", async () => 1)).toBe(1);
    open = await listAlerts(db);
    expect(open.map((a) => a.subject)).toEqual(["Monthly backup"]);
  });
});
