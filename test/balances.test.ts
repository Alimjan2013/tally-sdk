import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { expectedAt, movements, summarize, validateCalibrate, makeSnapshot, type BalanceRow, type Snapshot } from "../src/core/balances";
import { createTally, memoryStore } from "../src/index";
import { DEMO_ACCOUNTS as ACC } from "../src/core/demo";
import { parseRevolut } from "../src/core/parsers/revolut";
import { parseWise } from "../src/core/parsers/wise";
import { getSource } from "../src/sources";
import { classify } from "./helpers/classify";
import { knowFor } from "./helpers/know";
import type { LedgerRow } from "../src/core/types";

const fx = (f: string) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url), "utf8");
const profile = knowFor({ self: /meikalainen|matti/i, partner: /virtanen|liisa/i, kitty: { account: "Everyday", pocket: "Kitty" } });
const toRow = (r: LedgerRow): BalanceRow => ({
  date: r.date, account: r.account, name: r.name, amount: r.amount, currency: r.currency, fee: r.fee,
  importId: r.importId, kind: r.kind, to: r.to ?? null, bankNotes: r.notes ?? "", amountHome: r.amountHome,
});
const snap = (account: Snapshot["account"], date: string, balance: number, created = "2026-01-01T00:00:00Z"): Snapshot => ({
  id: `${account}-${date}-${created}`, account, date, balance, currency: "EUR",
  source: "Manual", expected: null, gap: null, note: "", created,
});
const EUR = { EUR: 1 };
const row = (p: Partial<BalanceRow>): BalanceRow => ({
  date: "2026-11-10", account: "Business", name: "x", amount: 0, currency: "EUR", fee: 0, importId: "id", kind: "Spend", bankNotes: "", amountHome: p.amount ?? 0, ...p,
});

describe("movements", () => {
  it("moves money between Everyday and Rainy Day", () => {
    expect(movements(row({ account: "Everyday", name: "To EUR Savings Vault", amount: -150, kind: "Move", to: "Rainy Day" }), ACC, EUR)).toEqual([
      { account: "Everyday", amount: -150 },
      { account: "Rainy Day", amount: 150 },
    ]);
    expect(movements(row({ account: "Everyday", name: "From Savings Vault", amount: 150, kind: "Move", to: "Rainy Day" }), ACC, EUR)).toEqual([
      { account: "Everyday", amount: 150 },
      { account: "Rainy Day", amount: -150 },
    ]);
  });

  it("adds savings deposits to Rainy Day and Index Funds", () => {
    expect(movements(row({ name: "Matti Meikalainen", amount: -300, kind: "Move", to: "Fixed Term", bankNotes: "To Fixed Term (no matching transfer found)" }), ACC, EUR)).toContainEqual({ account: "Rainy Day", amount: 300 });
    expect(movements(row({ name: "Broker deposit", amount: -150, kind: "Move", to: "Index Funds" }), ACC, EUR)).toContainEqual({ account: "Index Funds", amount: 150 });
  });

  it("leaves a pocket that is not yours and non-EUR rows out", () => {
    expect(movements(row({ account: "Everyday", amount: -4.5, bankNotes: "Revolut Kitty · Paid from the club's kitty" }), ACC, EUR)).toEqual([]);
    expect(movements(row({ account: "Everyday", amount: 1, currency: "USD" }), ACC, EUR)).toEqual([]);
  });

  it("takes money put straight from savings into someone's pocket off the savings", () => {
    const defs = [...ACC, { ...ACC.find((a) => a.name === "Everyday")!, name: "Revolut", pockets: ["Kitty"] }];
    const into = { account: "Revolut", name: "From Savings Vault", amount: 80, bankNotes: "Revolut Kitty", names: "Rainy Day" };
    expect(movements(row(into), defs, EUR)).toEqual([{ account: "Rainy Day", amount: -80 }]);
    // Topped up from the main account, whose own line says so; spent from the pocket; the fund's own line; a pocket that is yours.
    for (const other of [{ names: null }, { amount: -80 }, { kind: "Move" as const, to: "Rainy Day" }, { bankNotes: "Revolut Savings" }]) expect(movements(row({ ...into, ...other }), defs, EUR)).toEqual([]);
  });

  it("counts an account's fee and only Travel Money's EUR side", () => {
    expect(movements(row({ account: "Everyday", amount: -10, fee: 0.5 }), ACC, EUR)).toEqual([{ account: "Everyday", amount: -10.5 }]);
    expect(movements(row({ account: "Travel Money", name: "Converted 400.00 EUR to 3,000.00 DKK", amount: -400, kind: "Move", to: "Travel Money" }), ACC, EUR)).toEqual([{ account: "Travel Money", amount: -400 }]);
    expect(movements(row({ account: "Travel Money", currency: "DKK", amount: -3000 }), ACC, EUR)).toEqual([]);
    expect(movements(row({ account: "Travel Money", importId: "wise|EUR|BALANCE-1|DEBIT|fee", amount: -2 }), ACC, EUR)).toEqual([]);
  });
});

describe("expected balance", () => {
  it("is the last snapshot plus the rows after its day", () => {
    const snaps = [snap("Business", "2026-10-31", 1000), snap("Business", "2026-11-05", 900)];
    const rows = [row({ date: "2026-11-05", amount: -50 }), row({ date: "2026-11-06", amount: 3150 }), row({ date: "2026-11-20", amount: -40 })];
    expect(expectedAt(snaps, rows, "Business", "2026-11-10", ACC, EUR)).toMatchObject({ expected: 4050, count: 1, base: { date: "2026-11-05" } });
    expect(expectedAt(snaps, rows, "Business", "2026-11-30", ACC, EUR)?.expected).toBe(4010);
    expect(expectedAt(snaps, rows, "Index Funds", "2026-11-30", ACC, EUR)).toBeNull();
  });

  it("uses the later of two snapshots on the same day", () => {
    const snaps = [snap("Rainy Day", "2026-11-01", 100, "2026-11-01T08:00:00Z"), snap("Rainy Day", "2026-11-01", 250, "2026-11-01T09:00:00Z")];
    expect(expectedAt(snaps, [], "Rainy Day", "2026-11-29", ACC, EUR)?.expected).toBe(250);
  });

  it("records the gap when calibrating", () => {
    const s = makeSnapshot([snap("Index Funds", "2026-09-30", 3000)], [row({ date: "2026-10-15", name: "Broker deposit", amount: -150, kind: "Move", to: "Index Funds" })], { account: "Index Funds", date: "2026-11-29", balance: 3200, note: "" }, "Manual", ACC, EUR);
    expect(s).toMatchObject({ expected: 3150, gap: 50, currency: "EUR" });
  });

  it("expects money moved in from an account in another currency", async () => {
    const rates = (async () => Response.json({ rates: { SEK: 11 }, date: "2026-11-29" })) as unknown as typeof fetch;
    const tally = createTally({ store: memoryStore(), today: () => "2026-11-30", fetch: rates });
    await tally.tell({
      accounts: [{ name: "Main" }, { name: "Kronor", currency: "SEK", ledger: false, balance: true }],
      rules: [{ id: "saved", when: { direction: "out" }, then: { kind: "Move", to: "Kronor" } }],
    });
    await tally.balances.addSnapshot({ account: "Main", balance: 500, date: "2026-11-01" });
    await tally.balances.addSnapshot({ account: "Kronor", balance: 400, date: "2026-11-01" });
    await tally.import([{ importId: "1", account: "Main", date: "2026-11-10", name: "To Kronor", amount: -100, currency: "EUR", fee: 0, bankType: "" }]);
    await tally.run();
    const shown = (await tally.balances.summary()).summary.accounts.find((a) => a.account === "Kronor")!.balance;
    expect([shown, await tally.balances.addSnapshot({ account: "Kronor", balance: 1500 })]).toMatchObject([1500, { expected: 1500, gap: 0 }]);
    const [closing] = await tally.balances.fromStatement([{ account: "Kronor", date: "2026-11-20", balance: 1490, currency: "SEK" }]);
    expect(closing).toMatchObject({ expected: 1500, gap: -10 });
  });
});

describe("reconciles with statement balances", () => {
  it("a joint Revolut file: the opening balance plus imported rows gives the closing balance", () => {
    const csv = fx("revolut-joint.csv");
    const rows = parseRevolut(csv, "Our Home").map((r) => classify(r, profile)).map(toRow);
    const [close] = getSource("revolut-joint")!.doBalances!(csv);
    const first = csv.split("\n")[1].split(",");
    const opening = Number(first.at(-1)) - Number(first.at(-5)) + Number(first.at(-4));
    const exp = expectedAt([snap("Our Home", rows.map((r) => r.date).sort()[0].replace(/\d\d$/, "00"), opening)], rows, "Our Home", close.date, ACC, EUR);
    expect(exp?.expected).toBeCloseTo(close.balance, 2);
  });

  it("a personal Revolut file follows the Current balance; the savings account gets the vault moves", () => {
    const csv = fx("revolut-personal.csv");
    const current = csv.trim().split("\n").slice(1).filter((l) => l.includes(",Current,") && l.includes(",EUR,COMPLETED,"));
    const bal = (l: string) => Number(l.split(",").at(-1));
    const amt = (l: string) => { const f = l.split(","); return Number(f.at(-5)) - Number(f.at(-4)); };
    const [close] = getSource("revolut")!.doBalances!(csv);
    expect(close).toMatchObject({ account: "Revolut", currency: "EUR" });
    const rows = parseRevolut(csv, "Everyday").map((r) => classify(r, profile)).map(toRow);
    const opening = bal(current[0]) - amt(current[0]);
    const exp = expectedAt([snap("Everyday", rows.map((r) => r.date).sort()[0].replace(/\d\d$/, "00"), opening)], rows, "Everyday", close.date, ACC, EUR);
    expect(exp?.expected).toBeCloseTo(close.balance, 2);
    const fundFlows = rows.filter((r) => /Savings Vault/.test(r.name)).reduce((t, r) => t + r.amount, 0);
    const savings = expectedAt([snap("Rainy Day", "2026-07-01", 1000)], rows, "Rainy Day", "2026-12-31", ACC, EUR);
    expect(savings!.expected - 1000).toBeCloseTo(-fundFlows, 2);
  });

  it("Wise: reads the EUR file's latest Running Balance, ignores other currencies", () => {
    expect(getSource("wise")!.doBalances!(fx("wise-eur.csv"))).toEqual([{ account: "Wise", date: "2026-11-18", balance: 1.2, currency: "EUR" }]);
    expect(getSource("wise")!.doBalances!(fx("wise-dkk.csv"))).toEqual([]);
    const rows = [...parseWise(fx("wise-eur.csv")), ...parseWise(fx("wise-dkk.csv"))].map((r) => classify({ ...r, account: "Travel Money" }, profile)).map(toRow);
    expect(expectedAt([snap("Travel Money", "2026-11-17", 1.2)], rows, "Travel Money", "2026-11-18", ACC, EUR)?.expected).toBeCloseTo(1.2, 2);
  });
});

describe("summary and input", () => {
  it("halves the joint account and lists accounts without a snapshot", () => {
    const s = summarize([snap("Our Home", "2026-11-01", 1000), snap("Rainy Day", "2026-11-01", 100)], [], { EUR: 1, DKK: 7.9 }, "2026-11-28", "2026-11-29", ACC);
    const joint = s.accounts.find((a) => a.account === "Our Home")!;
    expect(joint).toMatchObject({ balance: 1000, mineHome: 500, daysSinceSnapshot: 28 });
    expect(s.accounts.find((a) => a.account === "Rainy Day")!.mineHome).toBe(100);
    expect(s.netWorthHome).toBe(600);
    expect(s.missing).toContain("Index Funds");
  });

  it("validates a calibration", () => {
    expect(validateCalibrate({ account: "Index Funds", balance: 12.345 }, "2026-11-29", ACC)).toEqual({ account: "Index Funds", balance: 12.35, date: "2026-11-29", note: "" });
    expect(validateCalibrate({ account: "Nope", balance: 1 }, "2026-11-29", ACC)).toMatch(/account/);
    expect(validateCalibrate({ account: "Index Funds", balance: "1" }, "2026-11-29", ACC)).toMatch(/balance/);
    expect(validateCalibrate({ account: "Index Funds", balance: 1, date: "2026-12-01" }, "2026-11-29", ACC)).toMatch(/future/);
    expect(validateCalibrate({ account: "Index Funds", balance: 1, date: "2026-02-31" }, "2026-11-29", ACC)).toMatch(/a day that exists/);
  });
});
