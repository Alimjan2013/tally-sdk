import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseSPankki, parseAmount } from "../src/core/parsers/spankki";
import { parseWise } from "../src/core/parsers/wise";
import { classify } from "./helpers/classify";
import { knowFor } from "./helpers/know";

const profile = knowFor({ self: /meikalainen|matti/i, partner: /virtanen|liisa/i, employer: /acme works/i });
const load = (f: string) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url), "utf8");

describe("Wise", () => {
  const rows = [...parseWise(load("wise-eur.csv")), ...parseWise(load("wise-cny.csv"))].map((r) => classify(r, profile));
  const find = (s: string) => rows.find((r) => r.name.startsWith(s))!;

  it("turns EUR -> CNY -> family abroad into one expense plus the conversion fee (its EUR value: test/fx.test.ts)", () => {
    expect(find("Converted")).toMatchObject({ kind: "Move", to: "Wise" });
    expect(find("Wise conversion fee")).toMatchObject({ kind: "Spend", category: "Fees", amountHome: -2.34 });
    expect(find("Sent money")).toMatchObject({ kind: "Spend", category: "Family abroad", currency: "CNY", amountHome: null });
    // the CNY credit side of the conversion is not a row of its own
    expect(rows.filter((r) => r.name.startsWith("Converted"))).toHaveLength(1);
  });

  it("never counts a conversion as spending, also as the bank API words it", () => {
    const raw = { importId: "eb|Wise|1.BALANCE-1", account: "Wise" as const, date: "2026-11-22", currency: "EUR", fee: 0, notes: undefined };
    expect(classify({ ...raw, name: "BALANCE-6534897086 Converted 500.00 EUR to 3,641.72 CNY (fee: 2.34 EUR)", amount: -497.66, amountHome: -497.66, bankType: "OUT" }, profile)).toMatchObject({ kind: "Move", to: "Wise" });
    expect(classify({ ...raw, name: "BALANCE-6534897086 Converted 500.00 EUR to 3,641.72 CNY", amount: 3641.72, currency: "CNY", amountHome: null, bankType: "IN" }, profile)).toMatchObject({ kind: "Move", to: "Wise" });
  });

  it("handles top-ups, card payments and cashback", () => {
    expect(find("Received money").kind).toBe("Move");
    expect(find("Fitness24seven")).toMatchObject({ kind: "Spend", category: "Health", needsReview: false });
    expect(find("Cashback").kind).toBe("Earn");
  });
});

describe("S-Pankki", () => {
  it("parses Finnish amounts", () => {
    expect(parseAmount("-1 400,00 €")).toBe(-1400);
    expect(parseAmount("+2 788,09 €")).toBe(2788.09);
    expect(parseAmount("-22.01")).toBe(-22.01);
  });

  const rows = parseSPankki(load("spankki.csv")).map((r) => classify(r, profile));
  const find = (s: string) => rows.find((r) => r.name === s)!;

  it("classifies salary, own transfers and spending", () => {
    expect(find("ACME WORKS OY")).toMatchObject({ kind: "Earn", category: "Salary" });
    expect(find("Matti Meikalainen").kind).toBe("Move");
    expect(find("Matti Meikalainen & Liisa Virtanen").kind).toBe("Move");
    expect(find("Revolut**1234*").kind).toBe("Move");
    expect(find("Trustly Group AB").kind).toBe("Move");
    expect(find("MOB.PAY*BOOKBEAT")).toMatchObject({ kind: "Spend", category: "Subscriptions & Tech", needsReview: false });
    expect(find("MOB.PAY*SOMEONE")).toMatchObject({ kind: "Spend", needsReview: true });
  });
});
