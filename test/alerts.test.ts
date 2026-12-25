import { describe, expect, it } from "vitest";
import { DEMO_ACCOUNTS as ACC } from "../src/core/demo";
import { checkBalances, checkBankAccounts, checkBills, checkConnections, checkConversions, describe as describeAlert, listAlerts, recordJob, saveFound, setAlertStatus } from "../src/core/alerts";
import type { BalanceRow, Snapshot } from "../src/core/balances";
import type { AccountDef } from "../src/core/accounts";
import type { Fact } from "../src/core/project";
import { testDb } from "./helpers/pglite";

const snap = (id: string, account: string, date: string, balance: number, source: Snapshot["source"] = "Statement"): Snapshot =>
  ({ id, account, date, balance, currency: "EUR", source, expected: null, gap: null, note: "", created: `${date}T05:00:00Z` }) as Snapshot;
const row = (date: string, amount: number, account = "Everyday", name = "Shop"): BalanceRow => ({ date, account, name, amount, currency: "EUR", fee: 0, importId: `${account}|${date}|${amount}`, kind: "Spend", bankNotes: "", amountHome: amount });

const TODAY = "2026-11-30";
const EUR = { EUR: 1 };
const fresh = (acc: string) => snap(`f-${acc}`, acc, "2026-11-29", 100, "Manual");
// Every other account has a recent balance, so only what a test sets up is found.
const others = (except: string) =>
  ["Business", "Everyday", "Rainy Day", "Index Funds", "Our Home", "Travel Money", "Rainy Day", "Index Funds"].filter((a) => a !== except).map(fresh);

describe("checkBalances", () => {
  it("counts money moved into an account in another currency, and allows for the day's rate", () => {
    const defs = [...ACC, { ...ACC.find((a) => a.name === "Everyday")!, name: "Kronor", currency: "SEK" }];
    const moved = { ...row("2026-11-15", -100, "Everyday", "To Kronor"), kind: "Move" as const, to: "Kronor" };
    const saved = (balance: number) => [...others("Everyday"), fresh("Everyday"), snap("a", "Kronor", "2026-11-10", 500), snap("b", "Kronor", "2026-11-20", balance)];
    const rates = { EUR: 1, SEK: 11 };
    const gaps = (balance: number) => checkBalances(saved(balance), [moved], TODAY, defs, rates).filter((f) => f.subject === "Kronor");
    expect(gaps(1600)).toEqual([]);
    expect(gaps(1580)).toEqual([]); // the bank's rate that day was a little lower
    expect(gaps(500)).toMatchObject([{ kind: "balance_gap", detail: { expected: 1600, gap: -1100 } }]);
  });

  it("finds a statement balance that doesn't match the one before plus the rows between", () => {
    const snaps = [...others("Everyday"), snap("a", "Everyday", "2026-11-20", 500), snap("b", "Everyday", "2026-11-25", 430)];
    const rows = [row("2026-11-21", -40), row("2026-11-24", -20)];
    const found = checkBalances(snaps, rows, TODAY, ACC, EUR);
    expect(found).toEqual([
      { kind: "balance_gap", subject: "Everyday", ref: "b", detail: { date: "2026-11-25", from: "2026-11-20", fromBalance: 500, rows: 2, expected: 440, reported: 430, gap: -10, currency: "EUR" } },
    ]);
    expect(describeAlert(found[0]).title).toBe("Everyday is off by −€10.00");
    // The missing row arrives: the gap is gone.
    expect(checkBalances(snaps, [...rows, row("2026-11-23", -10)], TODAY, ACC, EUR)).toEqual([]);
  });

  it("ignores a balance read early in the day when the next statement balance adds up", () => {
    // Read at midday: the evening transfer wasn't booked yet. The next day's balance includes it.
    const snaps = [...others("Everyday"), snap("a", "Everyday", "2026-11-20", 500), snap("b", "Everyday", "2026-11-25", 500), snap("c", "Everyday", "2026-11-26", 400)];
    const rows = [row("2026-11-25", -100)];
    expect(checkBalances(snaps, rows, TODAY, ACC, EUR)).toEqual([]);
    // Without a later balance that settles it, it is still a gap.
    expect(checkBalances(snaps.filter((s) => s.id !== "c"), rows, TODAY, ACC, EUR).map((f) => f.ref)).toEqual(["b"]);
    // And the balance after the early one isn't blamed for it.
    expect(checkBalances(snaps.filter((s) => s.id !== "b"), rows, TODAY, ACC, EUR)).toEqual([]);
  });

  it("waits two days before checking a balance, and ignores cents", () => {
    const snaps = [...others("Everyday"), snap("a", "Everyday", "2026-11-20", 500), snap("b", "Everyday", "2026-11-29", 430)];
    expect(checkBalances(snaps, [], TODAY, ACC, EUR)).toEqual([]);
    const s2 = [...others("Everyday"), snap("a", "Everyday", "2026-11-20", 500), snap("b", "Everyday", "2026-11-25", 499.5)];
    expect(checkBalances(s2, [], TODAY, ACC, EUR)).toEqual([]);
  });

  it("gives savings and investment accounts room for interest and markets", () => {
    const snaps = [...others("Rainy Day"), snap("a", "Rainy Day", "2026-11-01", 5000), snap("b", "Rainy Day", "2026-11-25", 5020)];
    expect(checkBalances(snaps, [], TODAY, ACC, EUR)).toEqual([]);
  });

  it("finds a cash account below zero and accounts with no balance for weeks", () => {
    const snaps = [...others("Business").filter((s) => s.account !== "Index Funds"), snap("s", "Business", "2026-11-28", 30, "Manual"), snap("n", "Index Funds", "2026-10-01", 2700, "Manual")];
    const found = checkBalances(snaps, [row("2026-11-29", -50, "Business")], TODAY, ACC, EUR);
    expect(found.map((f) => [f.kind, f.subject, f.ref])).toEqual([
      ["balance_negative", "Business", "s"],
      ["balance_stale", "Index Funds", "n"],
    ]);
  });
});

describe("missing lines", () => {
  const conn = { id: "c", bank: "Travel Money", status: "active", validUntil: null, lastError: null, lastSyncAt: null };
  const acc = (currency: string, ledgerAccount: string | null) => ({ uid: `u-${currency}`, iban: `GB-${currency}`, name: "Robin", currency, ledgerAccount });

  it("asks about a connected account whose lines don't come in, keyed by IBAN", () => {
    const found = checkBankAccounts([{ ...conn, accounts: [acc("EUR", "Travel Money"), acc("DKK", null)] }, { ...conn, status: "revoked", accounts: [acc("USD", null)] }]);
    expect(found).toEqual([{ kind: "bank_rows_off", subject: "Travel Money DKK", ref: "GB-DKK", detail: { bank: "Travel Money", name: "Robin", currency: "DKK" } }]);
    expect(describeAlert(found[0]).title).toBe("Travel Money: the DKK account's lines don't come in");
  });

  const fact = (date: string, text: string, amount: number, currency = "EUR"): Fact => ({
    id: `${date}${text}`, type: "bank", source: "import", externalId: null, account: "Travel Money", date, amount: currency === "EUR" ? amount : null, currency: "EUR", created: "",
    data: { bankText: text, origAmount: amount, origCurrency: currency },
  });

  it("asks where money converted into a currency went when tally has no lines in it after that", () => {
    const facts = [
      fact("2026-11-18", "Converted 400.00 EUR to 3,000.00 DKK", -398),
      fact("2026-11-18", "Sent money to Robin", -3000, "DKK"),
      fact("2026-12-06", "BALANCE-1 Converted 200.00 EUR to 1,480.00 DKK (fee: 1.00 EUR)", -199),
    ];
    const found = checkConversions(facts, "2026-12-10");
    expect(found).toEqual([{ kind: "money_unseen", subject: "Travel Money DKK", ref: "Travel Money|DKK", detail: { account: "Travel Money", currency: "DKK", home: "EUR", eur: 199, count: 1, first: "2026-12-06", last: "2026-12-06" } }]);
    expect(describeAlert(found[0]).title).toBe("€199.00 went into DKK on Travel Money, and tally can't see where it went");
    // Once the DKK account's lines are in (here the receiving side of the conversion), nothing is asked.
    expect(checkConversions([...facts, fact("2026-12-06", "BALANCE-1 Converted 200.00 EUR to 1,480.00 DKK", 1480, "DKK")], "2026-12-10")).toEqual([]);
    // Older than the window: not asked about.
    expect(checkConversions(facts, "2027-03-01")).toEqual([]);
    // With SEK at home, a conversion out of SEK is what counts.
    const sek = { ...fact("2026-12-06", "Converted 3,000.00 SEK to 2,050.00 DKK", -3000), currency: "SEK", data: { bankText: "Converted 3,000.00 SEK to 2,050.00 DKK", origAmount: -3000, origCurrency: "SEK" } };
    const [asked] = checkConversions([sek], "2026-12-10", "SEK");
    expect(describeAlert(asked!).title).toMatch(/^kr\s3,000\.00 went into DKK on Travel Money/);
  });
});

describe("checkBills", () => {
  const sources: Record<string, { label: string; monthly?: boolean }> = { wallet: { label: "Wallet" }, bank: { label: "Bank" }, card: { label: "Card", monthly: true } };
  const account = (covered: AccountDef["covered"], countsFrom: string | null = "2026-01-01") => ({ name: "Bills", currency: "DKK", countsFrom, covered }) as AccountDef;
  const ask = (a: AccountDef, today: string) => checkBills([a, { name: "Bank sync" } as AccountDef], (id) => sources[id], today);
  const covered = [{ source: "wallet", from: "2026-01-01", to: "2026-12-23" }, { source: "bank", from: "2026-01-01", to: "2026-12-31" }, { source: "card", from: "2025-12-19", to: "2026-12-18" }];

  it("asks from the 1st for what last month still lacks, and not for a card's bill that isn't made yet", () => {
    expect(ask(account(covered), "2026-12-31")).toEqual([]);
    const [found] = ask(account(covered), "2027-01-01");
    expect(found).toEqual({ kind: "bills_missing", subject: "Bills", ref: "2026-12", detail: { month: "2026-12", bills: [{ label: "Wallet", after: "2026-12-23" }] } });
    expect(describeAlert(found!)).toEqual({ title: "Bills: bring in Dec's bills", text: "Until they are in, Dec looks cheaper than it was. Still missing: Wallet (after 23 Dec). Nothing paid that way? Press Seen it." });
    // January's card bill, made on the 18th, is asked for in February.
    expect(ask(account(covered), "2027-02-01")[0]!.detail.bills).toEqual([{ label: "Wallet", after: "2026-12-23" }, { label: "Bank", after: "2026-12-31" }, { label: "Card", months: ["2027-01"] }]);
  });

  it("is quiet once all are in, and for an account that doesn't count yet or has no files", () => {
    expect(ask(account([{ source: "wallet", from: "2026-01-01", to: "2026-12-31" }, ...covered.slice(1)]), "2027-01-20")).toEqual([]);
    expect(ask(account(covered, null), "2027-01-01")).toEqual([]);
    expect(ask(account(undefined), "2027-01-01")).toEqual([]);
  });
});

describe("checkConnections", () => {
  it("reports failed syncs, ended consents and ones ending within a week", () => {
    const now = new Date("2026-11-30T04:00:00Z");
    const found = checkConnections(
      [
        { id: "1", bank: "Business", status: "active", validUntil: "2026-12-04T00:00:00Z", lastError: null, lastSyncAt: null },
        { id: "2", bank: "Harbour Bank", status: "expired", validUntil: "2026-11-01T00:00:00Z", lastError: "401", lastSyncAt: null },
        { id: "4", bank: "Everyday", status: "active", validUntil: "2027-05-01T00:00:00Z", lastError: null, lastSyncAt: null },
      ],
      now,
    );
    expect(found.map((f) => [f.kind, f.subject])).toEqual([
      ["bank_expiring", "Business"],
      ["job_failed", "Bank sync · Harbour Bank"],
    ]);
    expect(describeAlert(found[1]).title).toBe("Harbour Bank needs a new consent");
  });
});

describe("alert storage", () => {
  it("opens, resolves when gone, and keeps a dismissed alert closed", async () => {
    const db = await testDb();
    const gap = { kind: "balance_gap" as const, subject: "Everyday", ref: "b", detail: { gap: -10 } };
    await saveFound(db, ["balance_gap"], [gap]);
    let open = await listAlerts(db);
    expect(open.map((a) => [a.subject, a.status, a.times])).toEqual([["Everyday", "open", 1]]);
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
