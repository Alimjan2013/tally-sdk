import { describe, expect, it } from "vitest";
import { classified, decideRow } from "../src/core/rules";
import { categorize } from "../src/core/rule-engine";
import { classify, classifyAll } from "./helpers/classify";
import { CLUB, houseRules, SUMMER_HOUSE } from "./helpers/household";
import { knowFor } from "./helpers/know";
import type { LedgerRow, RawRow } from "../src/core/types";

const kitty = { account: "Everyday", pocket: "Kitty" };
const full = knowFor({ self: /robin example/i, partner: /sam example/i, employer: /acme works/i, kitty });
/** Someone who told tally their rules, but no names, employer or kitty. */
const nameless = knowFor();

const line = (name: string, amount: number, extra: Partial<RawRow> = {}): RawRow =>
  ({ importId: "a", account: "Everyday", date: "2026-11-02", name, amount, currency: "EUR", amountHome: amount, fee: 0, bankType: "", ...extra }) as RawRow;
const joint = { account: "Our Home" };
const card = { bankType: "Card Payment" };
const kroner = { account: "Travel Money", currency: "DKK" };

type Case = [what: string, row: RawRow, rule: string, want: Partial<LedgerRow>];
const mine = { share: 1, needsReview: false };
const ours = { share: 0.5, needsReview: false };

const CASES: Case[] = [
  // The joint account
  ["money into the joint account", line("Transfer from Sam Example", 200, joint), "joint-contribution", { ...ours, kind: "Move", category: "Transfers", notes: "Contribution to joint account" }],
  ["a refund on the joint card", line("Greengrocer", 5, { ...joint, ...card }), "joint-contribution", { ...ours, kind: "Move", category: "Transfers" }],
  ["joint to you", line("To Robin Example", -20, joint), "joint-settlement", { share: 0.5, needsReview: true, kind: "Spend", category: null }],
  ["joint to your partner", line("To Sam Example", -20, joint), "joint-settlement", { share: 0.5, needsReview: true, kind: "Spend", category: null }],
  ["a known shop on the joint card", line("Greengrocer", -31, { ...joint, ...card }), "joint-spend", { ...ours, kind: "Spend", category: "Groceries" }],
  ["an unknown shop on the joint card", line("Unknown Shop", -31, { ...joint, ...card }), "joint-spend", { share: 0.5, needsReview: true, kind: "Spend", category: null }],
  ["savings words on the joint account change nothing", line("Savings Vault", -31, joint), "joint-spend", { share: 0.5, needsReview: true, kind: "Spend", category: null }],
  ["a joint line of nothing", line("Greengrocer", 0, joint), "joint-spend", { ...ours, kind: "Spend", category: "Groceries" }],

  // Names on your own accounts
  ["both names: to the joint account", line("Robin Example & Sam Example", -300), "to-from-joint", { ...mine, kind: "Move", category: "Transfers", notes: "To/from joint account" }],
  ["both names come before the salary", line("Acme Works Robin Example Sam Example", 300), "to-from-joint", { ...mine, kind: "Move" }],
  ["salary", line("ACME WORKS OY", 1845), "salary", { ...mine, kind: "Earn", category: "Salary" }],
  ["salary with your name on it", line("Acme Works, Robin Example", 1845), "salary", { ...mine, kind: "Earn", category: "Salary" }],
  ["money to your employer is not salary", line("Acme Works canteen", -8), "money-out", { share: 1, needsReview: true, kind: "Spend", category: null }],
  ["to yourself", line("Robin Example", -50, { bankType: "Transfer" }), "own-account", { ...mine, kind: "Move", category: "Transfers", notes: "Own account" }],
  ["from yourself", line("Robin Example", 50), "own-account", { ...mine, kind: "Move", category: "Transfers" }],
  ["from your partner", line("Sam Example", 40), "partner-in", { share: 1, needsReview: true, kind: "Move", to: "person", notes: "From your partner: paying you back?" }],
  ["to your partner", line("Sam Example", -40), "partner-out", { share: 1, needsReview: true, kind: "Spend", category: null, notes: "Paid to partner: shared cost or gift?" }],

  // The kitty: a pocket that isn't yours
  ["paid into the kitty", line("Top-up from Main", 60, { notes: "Everyday Kitty" }), "kitty-in", { ...mine, kind: "Spend", category: CLUB, amount: -60, amountHome: -60 }],
  ["paid from the kitty", line("Greengrocer", -60, { notes: "Everyday Kitty", ...card }), "kitty-out", { needsReview: false, share: 0, kind: "Spend", category: CLUB }],
  ["another account's pocket of that name is not the kitty", line("Greengrocer", -60, { account: "Business", notes: "Everyday Kitty", ...card }), "card-spend", { ...mine, category: "Groceries" }],

  // Savings
  ["into the vault", line("To EUR Savings Vault", -25), "saving-name", { ...mine, kind: "Move", to: "Rainy Day" }],
  ["out of the vault", line("From Savings Vault", 25), "saving-name", { ...mine, kind: "Move", to: "Rainy Day" }],
  ["into funds", line("To investment account", -25), "saving-name", { ...mine, kind: "Move", to: "Index Funds" }],
  ["onto the fixed term, in a savings pocket too", line("Fixed term deposit", -25, { notes: "Everyday Savings" }), "saving-name", { ...mine, kind: "Move", to: "Fixed Term" }],
  ["a savings pocket with no account named", line("Interest day", 1, { notes: "Everyday Savings" }), "saving-pocket", { ...mine, kind: "Move", to: "Savings" }],
  ["a card payment from a savings pocket is spending", line("Greengrocer", -4, { notes: "Everyday Savings", ...card }), "card-spend", { ...mine, kind: "Spend", category: "Groceries" }],

  // Currencies and fees
  ["an exchange by its type", line("Exchanged to USD", -10, { bankType: "Exchange" }), "exchange-type", { ...mine, kind: "Move", to: "Everyday" }],
  ["a conversion by its type", line("BALANCE-1", -10, { account: "Travel Money", bankType: "CONVERSION" }), "exchange-type", { ...mine, kind: "Move", to: "Travel Money" }],
  ["a conversion by its words", line("BALANCE-1 Converted 400.00 EUR to 3,000.00 DKK (fee: 2.00 EUR)", -398, { account: "Travel Money" }), "exchange-text", { ...mine, kind: "Move", to: "Travel Money" }],
  ["the bank's fee", line("Travel Money", -2, { bankType: "FEE" }), "bank-fee", { ...mine, kind: "Spend", category: "Fees" }],
  ["kroner sent to yourself, worth something at home", line("Sent money to Robin Example", -300, { ...kroner, amountHome: -40 }), "summer-house", { ...mine, kind: "Spend", category: SUMMER_HOUSE, amountHome: -40 }],
  ["kroner sent to yourself, worth unknown", line("Sent money to Robin Example", -300, { ...kroner, amountHome: null }), "summer-house", { share: 1, needsReview: true, category: SUMMER_HOUSE, amountHome: null }],
  ["kroner from yourself", line("Robin Example", 300, { ...kroner, amountHome: null }), "own-account", { ...mine, kind: "Move" }],

  // Moves and money in
  ["a top-up", line("Apple Pay deposit by *1234", 50, { bankType: "TOPUP" }), "top-up", { ...mine, kind: "Move", category: "Transfers" }],
  ["a broker's deposit", line("Broker deposit", -50), "top-up", { ...mine, kind: "Move", category: "Transfers" }],
  ["cashback", line("Cashback", 0.5), "cashback", { ...mine, kind: "Earn", category: "Other Income" }],
  ["a card refund", line("Greengrocer", 5, { bankType: "CARD" }), "card-refund", { ...mine, kind: "Spend", category: "Refunds" }],
  ["money from someone else", line("Friend Person", 38), "money-in", { share: 1, needsReview: true, kind: "Spend", category: null }],

  // Spending
  ["a known shop", line("Greengrocer Central", -12, { bankType: "Charge" }), "card-spend", { ...mine, kind: "Spend", category: "Groceries" }],
  ["an unknown shop", line("Unknown Shop", -12, card), "card-spend", { share: 1, needsReview: true, kind: "Spend", category: null }],
  ["a bank line to a known shop", line("POWER COMPANY OY", -61), "money-out", { ...mine, kind: "Spend", category: "Utilities" }],
  ["a transfer to a known shop is still asked about", line("Power Company", -61, { bankType: "Transfer" }), "money-out", { share: 1, needsReview: true, kind: "Spend", category: "Utilities" }],
  ["a bank line to nobody known", line("Someone", -14), "money-out", { share: 1, needsReview: true, kind: "Spend", category: null }],
];

describe("rules as data: the first rule that matches decides", () => {
  it.each(CASES)("%s", (_what, row, rule, want) => {
    const dec = decideRow(row, full);
    expect(dec.ruleId).toBe(rule);
    expect(classified(row, dec, full)).toMatchObject(want);
  });

  it("has a case for every rule of the household", () => {
    const rules = houseRules({ employer: "x", kitty }).map((r) => r.id);
    expect([...new Set(CASES.map((c) => c[2]))].sort()).toEqual([...rules].sort());
  });

  it("without names, an employer or a kitty those rules never match, and the line is asked about or read as any other", () => {
    const decided = (r: RawRow) => [decideRow(r, nameless).ruleId, classify(r, nameless).needsReview];
    expect(decided(line("ACME WORKS OY", 1845))).toEqual(["money-in", true]);
    expect(decided(line("Robin Example & Sam Example", -300))).toEqual(["money-out", true]);
    expect(decided(line("Sam Example", 40))).toEqual(["money-in", true]);
    expect(decided(line("To Sam Example", -20, joint))).toEqual(["joint-spend", true]);
    expect(decided(line("Greengrocer", -60, { notes: "Everyday Kitty", ...card }))).toEqual(["card-spend", false]);
  });

  it("decides the same whatever the amount, currency or bank type a rule doesn't ask about", () => {
    for (const amount of [-120.5, -3])
      for (const currency of ["EUR", "DKK", "USD"])
        for (const bankType of ["Card Payment", "Charge", "CARD"])
          expect(decideRow(line("Greengrocer", amount, { currency, bankType }), full)).toMatchObject({ ruleId: "card-spend", kind: "Spend", category: "Groceries" });
  });

  it("keeps rows out that a rule says are not yours, and names the category by its first pattern", () => {
    const rows = [line("Sports Hall", -4, { notes: "Everyday Kitty", ...card }), line("Corner Cafe", -4, card)];
    expect(classifyAll(rows, full).map((r) => r.name)).toEqual(["Corner Cafe"]);
    for (const [name, category] of [["Pizza Place", "Restaurants"], ["Bank fee", "Fees"], ["Hotel fee", "Fees"], ["Lakeside Hotel", "Lodging"], ["IKEA 12", "Shopping"], ["Unknown", null]] as const) expect(categorize(name, full)).toBe(category);
  });
});
