import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseSPankki, parseAmount } from "../src/core/parsers/spankki";
import { parseWise } from "../src/core/parsers/wise";
import { classify } from "./helpers/classify";
import { knowFor } from "./helpers/know";

const profile = knowFor({ self: /meikalainen|matti/i, partner: /virtanen|liisa/i, employer: /acme works/i });
const load = (f: string) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url), "utf8");

describe("Wise", () => {
  const rows = [...parseWise(load("wise-eur.csv")), ...parseWise(load("wise-dkk.csv"))].map((r) => classify(r, profile));
  const find = (s: string) => rows.find((r) => r.name.startsWith(s))!;

  it("turns EUR -> DKK -> a payout to yourself into one expense plus the conversion fee (its EUR value: test/fx.test.ts)", () => {
    expect(find("Converted")).toMatchObject({ kind: "Move", to: "Wise" });
    expect(find("Wise conversion fee")).toMatchObject({ kind: "Spend", category: "Fees", amountHome: -2 });
    expect(find("Sent money")).toMatchObject({ kind: "Spend", category: "Summer House", currency: "DKK", amountHome: null });
    // the DKK credit side of the conversion is not a row of its own
    expect(rows.filter((r) => r.name.startsWith("Converted"))).toHaveLength(1);
  });

  it("never counts a conversion as spending, also as the bank API words it", () => {
    const raw = { importId: "eb|Wise|1.BALANCE-1", account: "Wise" as const, date: "2026-11-18", currency: "EUR", fee: 0, notes: undefined };
    expect(classify({ ...raw, name: "BALANCE-1000000001 Converted 400.00 EUR to 3,000.00 DKK (fee: 2.00 EUR)", amount: -398, amountHome: -398, bankType: "OUT" }, profile)).toMatchObject({ kind: "Move", to: "Wise" });
    expect(classify({ ...raw, name: "BALANCE-1000000001 Converted 400.00 EUR to 3,000.00 DKK", amount: 3000, currency: "DKK", amountHome: null, bankType: "IN" }, profile)).toMatchObject({ kind: "Move", to: "Wise" });
  });

  it("keeps euros that came in from another currency, as an exchange", () => {
    const [head] = load("wise-eur.csv").split("\n");
    const cols = head!.split(",").map((c) => c.replace(/"/g, "").trim());
    const line = (v: Record<string, string>) => cols.map((c) => v[c] ?? "").join(",");
    const got = parseWise([head, line({ "TransferWise ID": "BALANCE-9", Date: "22-11-2026", Amount: "134.00", Currency: "EUR", "Transaction Details Type": "CONVERSION", "Transaction Type": "CREDIT", Description: "Converted 1000.00 DKK to 134.00 EUR", "Total fees": "0.50" })].join("\n"));
    expect(got).toHaveLength(1);
    expect(classify(got[0]!, profile)).toMatchObject({ kind: "Move", to: "Wise", amountHome: 134 });
  });

  it("handles top-ups, card payments and cashback", () => {
    expect(find("Received money").kind).toBe("Move");
    expect(find("Book Corner")).toMatchObject({ kind: "Spend", category: "Shopping", needsReview: false });
    expect(find("Cashback").kind).toBe("Earn");
  });
});

describe("S-Pankki", () => {
  it("parses Finnish amounts", () => {
    expect(parseAmount("-1 250,00 €")).toBe(-1250);
    expect(parseAmount("+2 345,60 €")).toBe(2345.6);
    expect(parseAmount("-21.40")).toBe(-21.40);
    expect(parseAmount("-1.250,00")).toBe(-1250);
    expect(parseAmount("1,250.00")).toBe(1250);
  });

  it("skips a line without a date, like a total", () => {
    expect(parseSPankki("Date,Description,Amount\n20.11.2026,Shop,-5\nTotal,,-5").map((r) => r.date)).toEqual(["2026-11-20"]);
  });

  const rows = parseSPankki(load("spankki.csv")).map((r) => classify(r, profile));
  const find = (s: string) => rows.find((r) => r.name === s)!;

  it("classifies salary, own transfers and spending", () => {
    expect(find("ACME WORKS OY")).toMatchObject({ kind: "Earn", category: "Salary" });
    expect(find("Matti Meikalainen").kind).toBe("Move");
    expect(find("Broker deposit").kind).toBe("Move");
    expect(find("To savings vault")).toMatchObject({ kind: "Move", to: "Rainy Day" });
    expect(find("POWER COMPANY OY")).toMatchObject({ kind: "Spend", category: "Utilities", needsReview: false });
    expect(find("MOB.PAY*NETFLIX")).toMatchObject({ kind: "Spend", category: "Subscriptions", needsReview: false });
    expect(find("MOB.PAY*SOMEONE")).toMatchObject({ kind: "Spend", needsReview: true });
  });
});
