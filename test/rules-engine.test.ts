import { describe, expect, it } from "vitest";
import { decideRow } from "../src/core/rules";
import { categorize } from "../src/core/rule-engine";
import { classify, classifyAll } from "./helpers/classify";
import { knowFor, type TestHousehold } from "./helpers/know";
import type { RawRow } from "../src/core/types";
import * as legacy from "./legacy-rules";

const profiles: TestHousehold[] = [
  { self: /robin example/i, partner: /partner example/i },
  { self: /robin example/i, partner: /partner example/i, employer: /acme oy/i, familyPocket: "Kid" },
  { self: /^$/i, partner: /^$/i },
];
const knows = new Map(profiles.map((p) => [p, knowFor(p)]));
const accounts = ["S-Pankki", "Revolut", "Revolut Joint", "Wise", "Nordnet", "Abroad", "Elsewhere"];
const bankTypes = ["Card Payment", "Charge", "CARD", "Transfer", "Exchange", "CONVERSION", "FEE", "TOPUP", "", "Trustly"];
const names = [
  "Prisma Kamppi", "Unknown Shop", "Kodit Rent", "Helen", "Booking.com Hotel", "Wolt", "Spotify", "HSL", "Apteekki", "Ikea", "Bank fee",
  "Robin Example", "Partner Example", "Robin Example to Partner Example", "Transfer from Acme Oy", "Flexible Cash Funds", "Nordnet deposit",
  "Converted 500.00 EUR to 3,641.72 CNY", "Apple Pay Deposit", "Trustly Group", "Revolut**1234*", "Cashback", "Sent money to Robin Example",
  "Refund PayPal", "Joe Smith", "Robo Portfolio",
];
const notesList = [undefined, "", "Revolut Savings", "Revolut Kid", "Revolut Current", "Savings pocket"];
const amounts = [-120.5, -3, 0, 4, 800];
const currencies = ["EUR", "CNY", "USD"];

describe("rules as data give the same decisions as the code they replaced", () => {
  it("agrees on every combination of account, bank type, name, notes, amount and profile", () => {
    let n = 0;
    for (const p of profiles)
      for (const account of accounts)
        for (const bankType of bankTypes)
          for (const name of names)
            for (const notes of notesList)
              for (const amount of amounts)
                for (const currency of currencies) {
                  const r = { importId: `x${n}`, account, date: "2026-11-02", name, amount, currency, amountHome: currency !== "EUR" && n % 7 === 0 ? null : amount, fee: 0, bankType, notes } as unknown as RawRow;
                  const want = legacy.classify(r, p as legacy.Profile);
                  const got = classify(r, knows.get(p)!);
                  if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`differs for ${JSON.stringify(r)} with ${JSON.stringify(p)}:\n new ${JSON.stringify(got)}\n old ${JSON.stringify(want)}`);
                  n++;
                }
    expect(n).toBeGreaterThan(300000);
  }, 120000);

  it("keeps the same rows out and the same categories", () => {
    const p = profiles[1];
    const rows = [{ importId: "a", account: "Revolut", date: "2026-11-02", name: "Cafe", amount: -4, currency: "EUR", amountHome: -4, fee: 0, bankType: "Card Payment", notes: "Revolut Kid" }] as unknown as RawRow[];
    expect(classifyAll(rows, knowFor(p))).toEqual(legacy.classifyAll(rows, p as legacy.Profile));
    for (const name of names) expect(categorize(name, knowFor())).toBe(legacy.categorize(name));
  });

  it("says which rule decided", () => {
    const r = { importId: "a", account: "Revolut", date: "2026-11-02", name: "Prisma", amount: -4, currency: "EUR", amountHome: -4, fee: 0, bankType: "Card Payment" } as unknown as RawRow;
    expect(decideRow(r, knowFor(profiles[0])).ruleId).toBe("card-spend");
    expect(decideRow({ ...r, account: "Revolut Joint" }, knowFor(profiles[0])).ruleId).toBe("joint-spend");
  });
});
