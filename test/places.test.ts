import { describe, expect, it } from "vitest";
import { cancelled } from "../src/core/places/came-back";
import { totals, type Line } from "../src/core/places/places";
import { messageOf, readLines } from "../src/core/places/read";
import type { Debt } from "../src/core/debts";
import type { Person } from "../src/core/people";
import type { Txn } from "../src/core/report";
import type { Loaded } from "../src/core/view";
import { DEMO_ACCOUNTS } from "../src/core/demo";

const withRobin = (id: string, date: string, cents: number, paid: Line["paid"] = { cents, currency: "EUR" }): Line => ({
  id, date, cents, paid, parts: [{ cents, place: { in: "with", who: "Robin" } }],
});
const row = (id: string, date: string, amountHome: number, extra: Partial<Txn> = {}): Txn => ({
  id, date, name: id, account: "Everyday", amountHome, kind: "Spend", category: "Travel", share: 1, needsReview: false, notes: "", matched: false, ...extra,
});
const people: Person[] = [
  { id: "me", name: "Matti", relation: "me", aliases: ["Matti Example"], notes: "", archived: false },
  { id: "p", name: "Liisa", relation: "partner", aliases: ["Liisa Example"], notes: "", archived: false },
  { id: "r", name: "Robin", relation: "friend", aliases: [], notes: "", archived: false },
];
const debt = (personId: string, txnId: string, kind: Debt["kind"], amount: number): Debt => ({
  id: `${personId}-${txnId}`, personId, txnId, kind, amount, weight: 1, source: "you", note: "", date: "2026-03-01", name: "", rowAmount: null,
});
const loaded = (rows: Txn[], debts: Debt[] = []) => ({ rows, debts, people, things: DEMO_ACCOUNTS.map((a) => ({ id: a.name, type: "account", key: null, name: a.name, data: a, archived: false })), core: { facts: [] } }) as unknown as Loaded;
const sums = (l: Loaded) => {
  const t = totals(readLines(l));
  return { earned: t.earned, spent: t.spent, withOthers: Object.fromEntries([...t.withOthers].filter(([, c]) => c)) };
};

describe("money that went to someone and came back", () => {
  it("cancels the same amount there and back, the nearest first", () => {
    expect(cancelled([withRobin("a", "2026-03-01", -5000), withRobin("b", "2026-03-20", -5000), withRobin("c", "2026-03-22", 5000)])).toEqual([["b", "c"]]);
  });

  it("cancels several payments against one", () => {
    expect(cancelled([withRobin("a", "2026-03-01", -3000), withRobin("b", "2026-03-02", -2000), withRobin("c", "2026-03-05", 5000)])).toEqual([["a", "b", "c"]]);
  });

  it("compares what was paid, not what it was worth that day", () => {
    const dkk = (cents: number) => ({ cents, currency: "DKK" });
    expect(cancelled([withRobin("a", "2026-03-01", -1000, dkk(-7500)), withRobin("b", "2026-04-01", 1020, dkk(7500))])).toEqual([["a", "b"]]);
  });

  it("sees a swap of one currency for another within days, not months later", () => {
    const back = (date: string) => cancelled([withRobin("a", "2026-03-01", -10000), withRobin("b", date, 10100, { cents: 75000, currency: "DKK" })]);
    expect(back("2026-03-03")).toEqual([["a", "b"]]);
    expect(back("2026-05-03")).toEqual([]);
  });

  it("leaves different amounts alone", () => {
    expect(cancelled([withRobin("a", "2026-03-01", -5000), withRobin("b", "2026-03-02", 4000)])).toEqual([]);
  });
});

describe("where the money of a line went", () => {
  it("puts a split cost partly outside, partly with the person, and takes it back when they pay", () => {
    const hotel = row("Hotel", "2026-03-01", -90, { share: 2 / 3 });
    expect(sums(loaded([hotel], [debt("r", "Hotel", "split", 30)]))).toEqual({ earned: 0, spent: 6000, withOthers: { Robin: 3000 } });
    const back = row("Robin", "2026-03-04", 30, { kind: "Move", to: "person" });
    expect(sums(loaded([hotel, back], [debt("r", "Hotel", "split", 30), debt("r", "Robin", "repaid", -30)]))).toEqual({ earned: 0, spent: 6000, withOthers: {} });
  });

  it("keeps money nobody explained with the person, not in what you spent", () => {
    const l = loaded([row("Robin", "2026-03-01", -50, { kind: "Move", to: "person" })]);
    expect(sums(l)).toEqual({ earned: 0, spent: 0, withOthers: { Robin: 5000 } });
    expect(totals(readLines(l)).unexplained.get("Robin")).toBe(5000);
  });

  it("counts your half of a joint cost, and a cost of only the other owner as theirs", () => {
    const joint = { account: "Our Home" };
    expect(sums(loaded([row("Rent", "2026-03-01", -100, { ...joint, share: 0.5 })]))).toEqual({ earned: 0, spent: 5000, withOthers: {} });
    expect(sums(loaded([row("Card", "2026-03-01", -100, { ...joint, share: 0 })]))).toEqual({ earned: 0, spent: 0, withOthers: { Liisa: 5000 } });
  });

  it("doesn't count money from the joint account to you as spent: half of it is the other owner's", () => {
    const out = row("Matti Example", "2026-03-01", -40, { account: "Our Home", share: 0.5 });
    expect(sums(loaded([out]))).toEqual({ earned: 0, spent: 0, withOthers: { Liisa: -2000 } });
  });
});

it("tells what a person wrote from what the app fills in", () => {
  expect(messageOf("转账备注:happy birthday · 微信")).toBe("happy birthday");
  expect(messageOf("转账备注:微信转账 · 微信 · 零钱")).toBeNull();
  expect(messageOf("")).toBeNull();
});
