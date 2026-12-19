import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { expectedAt, movements, summarize, validateCalibrate, makeSnapshot, type BalanceRow, type Snapshot } from "../src/core/balances";
import { DEMO_ACCOUNTS as ACC } from "../src/core/demo";
import { parseRevolut } from "../src/core/parsers/revolut";
import { parseWise } from "../src/core/parsers/wise";
import { getSource } from "../src/sources";
import { classify } from "./helpers/classify";
import { knowFor } from "./helpers/know";
import type { LedgerRow } from "../src/core/types";

const fx = (f: string) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url), "utf8");
const profile = knowFor({ self: /meikalainen|matti/i, partner: /virtanen|liisa/i, familyPocket: "Savings" });
const toRow = (r: LedgerRow): BalanceRow => ({
  date: r.date, account: r.account, name: r.name, amount: r.amount, currency: r.currency, fee: r.fee,
  importId: r.importId, kind: r.kind, to: r.to ?? null, notes: r.notes ?? "", amountHome: r.amountHome,
});
const snap = (account: Snapshot["account"], date: string, balance: number, created = "2026-01-01T00:00:00Z"): Snapshot => ({
  id: `${account}-${date}-${created}`, account, date, balance, currency: "EUR",
  source: "Manual", expected: null, gap: null, note: "", created,
});
const row = (p: Partial<BalanceRow>): BalanceRow => ({
  date: "2026-11-10", account: "S-Pankki", name: "x", amount: 0, currency: "EUR", fee: 0, importId: "id", kind: "Spend", notes: "", amountHome: p.amount ?? 0, ...p,
});

describe("movements", () => {
  it("moves money between Main and Revolut Savings (Flexible Cash Funds)", () => {
    expect(movements(row({ account: "Revolut", name: "To EUR Flexible Cash Funds", amount: -150, kind: "Move", to: "Revolut Savings" }), ACC)).toEqual([
      { account: "Revolut", amount: -150 },
      { account: "Revolut Savings", amount: 150 },
    ]);
    expect(movements(row({ account: "Revolut", name: "From Flexible Cash Funds", amount: 140, kind: "Move", to: "Revolut Savings" }), ACC)).toEqual([
      { account: "Revolut", amount: 140 },
      { account: "Revolut Savings", amount: -140 },
    ]);
  });

  it("sends Revolut investment transfers to Revolut Invest, not Danske", () => {
    expect(movements(row({ account: "Revolut", name: "To investment account", amount: -137, kind: "Move", to: "Revolut Invest" }), ACC)).toEqual([
      { account: "Revolut", amount: -137 },
      { account: "Revolut Invest", amount: 137 },
    ]);
  });

  it("adds savings deposits to Danske and Nordnet", () => {
    expect(movements(row({ name: "Matti Meikalainen", amount: -300, kind: "Move", to: "Danske Savings", notes: "To Danske Savings (no matching transfer found)" }), ACC)).toContainEqual({ account: "Danske", amount: 300 });
    expect(movements(row({ name: "Trustly Group AB", amount: -140, kind: "Move", to: "Nordnet" }), ACC)).toContainEqual({ account: "Nordnet", amount: 140 });
  });

  it("leaves the family pocket and non-EUR Revolut rows out", () => {
    expect(movements(row({ account: "Revolut", amount: -5.79, notes: "Revolut Savings · Paid from your family member's pocket" }), ACC)).toEqual([]);
    expect(movements(row({ account: "Revolut", amount: 1, currency: "USD" }), ACC)).toEqual([]);
  });

  it("counts a Revolut fee and only Wise's EUR side", () => {
    expect(movements(row({ account: "Revolut", amount: -10, fee: 0.5 }), ACC)).toEqual([{ account: "Revolut", amount: -10.5 }]);
    expect(movements(row({ account: "Wise", name: "Converted 500.00 EUR to 3,641.72 CNY", amount: -500, kind: "Move", to: "Wise" }), ACC)).toEqual([{ account: "Wise", amount: -500 }]);
    expect(movements(row({ account: "Wise", currency: "CNY", amount: -3641.72 }), ACC)).toEqual([]);
    expect(movements(row({ account: "Wise", importId: "wise|EUR|BALANCE-1|DEBIT|fee", amount: -2.34 }), ACC)).toEqual([]);
  });
});

describe("expected balance", () => {
  it("is the last snapshot plus the rows after its day", () => {
    const snaps = [snap("S-Pankki", "2026-10-31", 1000), snap("S-Pankki", "2026-11-05", 900)];
    const rows = [row({ date: "2026-11-05", amount: -50 }), row({ date: "2026-11-06", amount: 3150 }), row({ date: "2026-11-20", amount: -40 })];
    expect(expectedAt(snaps, rows, "S-Pankki", "2026-11-10", ACC)).toMatchObject({ expected: 4050, count: 1, base: { date: "2026-11-05" } });
    expect(expectedAt(snaps, rows, "S-Pankki", "2026-11-30", ACC)?.expected).toBe(4010);
    expect(expectedAt(snaps, rows, "Nordnet", "2026-11-30", ACC)).toBeNull();
  });

  it("uses the later of two snapshots on the same day", () => {
    const snaps = [snap("Danske", "2026-11-01", 100, "2026-11-01T08:00:00Z"), snap("Danske", "2026-11-01", 250, "2026-11-01T09:00:00Z")];
    expect(expectedAt(snaps, [], "Danske", "2026-11-29", ACC)?.expected).toBe(250);
  });

  it("records the gap when calibrating", () => {
    const s = makeSnapshot([snap("Nordnet", "2026-09-30", 3000)], [row({ date: "2026-10-15", name: "Trustly Group AB", amount: -140, kind: "Move", to: "Nordnet" })], { account: "Nordnet", date: "2026-11-29", balance: 3200, note: "" }, "Manual", ACC);
    expect(s).toMatchObject({ expected: 3140, gap: 60, currency: "EUR" });
  });
});

describe("reconciles with statement balances", () => {
  it("Revolut Joint: the opening balance plus imported rows gives the closing balance", () => {
    const csv = fx("revolut-joint.csv");
    const rows = parseRevolut(csv, "Revolut Joint").map((r) => classify(r, profile)).map(toRow);
    const [close] = getSource("revolut-joint")!.doBalances!(csv);
    const first = csv.split("\n")[1].split(",");
    const opening = Number(first.at(-1)) - Number(first.at(-5)) + Number(first.at(-4));
    const exp = expectedAt([snap("Revolut Joint", rows.map((r) => r.date).sort()[0].replace(/\d\d$/, "00"), opening)], rows, "Revolut Joint", close.date, ACC);
    expect(exp?.expected).toBeCloseTo(close.balance, 2);
  });

  it("Revolut Main follows the Current balance; Revolut Savings gets the cash fund moves", () => {
    const csv = fx("revolut-personal.csv");
    const current = csv.trim().split("\n").slice(1).filter((l) => l.includes(",Current,") && l.includes(",EUR,COMPLETED,"));
    const bal = (l: string) => Number(l.split(",").at(-1));
    const amt = (l: string) => { const f = l.split(","); return Number(f.at(-5)) - Number(f.at(-4)); };
    const [close] = getSource("revolut")!.doBalances!(csv);
    expect(close).toMatchObject({ account: "Revolut", currency: "EUR" });
    const rows = parseRevolut(csv).map((r) => classify(r, profile)).map(toRow);
    const opening = bal(current[0]) - amt(current[0]);
    const exp = expectedAt([snap("Revolut", rows.map((r) => r.date).sort()[0].replace(/\d\d$/, "00"), opening)], rows, "Revolut", close.date, ACC);
    expect(exp?.expected).toBeCloseTo(close.balance, 2);
    const fundFlows = rows.filter((r) => /Flexible Cash Funds/.test(r.name)).reduce((t, r) => t + r.amount, 0);
    const savings = expectedAt([snap("Revolut Savings", "2026-07-01", 1000)], rows, "Revolut Savings", "2026-12-31", ACC);
    expect(savings!.expected - 1000).toBeCloseTo(-fundFlows, 2);
  });

  it("Wise: reads the EUR file's latest Running Balance, ignores other currencies", () => {
    expect(getSource("wise")!.doBalances!(fx("wise-eur.csv"))).toEqual([{ account: "Wise", date: "2026-11-22", balance: 0.45, currency: "EUR" }]);
    expect(getSource("wise")!.doBalances!(fx("wise-cny.csv"))).toEqual([]);
    const rows = [...parseWise(fx("wise-eur.csv")), ...parseWise(fx("wise-cny.csv"))].map((r) => classify(r, profile)).map(toRow);
    expect(expectedAt([snap("Wise", "2026-11-21", 0.45)], rows, "Wise", "2026-11-22", ACC)?.expected).toBeCloseTo(0.45, 2);
  });
});

describe("summary and input", () => {
  it("halves the joint account and lists accounts without a snapshot", () => {
    const s = summarize([snap("Revolut Joint", "2026-11-01", 1000), snap("Danske", "2026-11-01", 100)], [], { EUR: 1, CNY: 7.9 }, "2026-11-28", "2026-11-29", ACC);
    const joint = s.accounts.find((a) => a.account === "Revolut Joint")!;
    expect(joint).toMatchObject({ balance: 1000, mineHome: 500, daysSinceSnapshot: 28 });
    expect(s.accounts.find((a) => a.account === "Danske")!.mineHome).toBe(100);
    expect(s.netWorthHome).toBe(600);
    expect(s.missing).toContain("Nordnet");
  });

  it("validates a calibration", () => {
    expect(validateCalibrate({ account: "Nordnet", balance: 12.345 }, "2026-11-29", ACC)).toEqual({ account: "Nordnet", balance: 12.35, date: "2026-11-29", note: "" });
    expect(validateCalibrate({ account: "Nope", balance: 1 }, "2026-11-29", ACC)).toMatch(/account/);
    expect(validateCalibrate({ account: "Nordnet", balance: "1" }, "2026-11-29", ACC)).toMatch(/balance/);
    expect(validateCalibrate({ account: "Nordnet", balance: 1, date: "2026-12-01" }, "2026-11-29", ACC)).toMatch(/future/);
  });
});
