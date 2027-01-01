/**
 * A made-up household to live through a situation in: Matti keeps Main and Vault, shares Joint with Liisa, and has a
 * friend, Robin. `live` imports the lines (in as many syncs as you say), runs every step after each, and tells what
 * the months come to.
 */
import { createTally, memoryStore, type Tally } from "../../src/index";
import type { Rule } from "../../src/core/rule-engine";

export type Account = "Main" | "Spare" | "Joint" | "Vault";
/** A bank line. `id` tells two equal ones apart. */
export interface Line {
  account: Account;
  date: string;
  name: string;
  amount: number;
  id?: string;
}
export const ME = "Matti Meikalainen";
export const PARTNER = "Liisa Laine";
export const US = `${ME} & ${PARTNER}`;
export const FRIEND = "Robin Roe";

const RULES: Rule[] = [
  { id: "joint-in", when: { joint: true, direction: "in" }, then: { kind: "Move" } },
  { id: "joint-settlement", when: { joint: true, mentionsAny: ["me", "partner"] }, then: { kind: "Spend", review: true, about: "settlement" } },
  { id: "joint-spend", when: { joint: true }, then: { kind: "Spend", category: "@merchant", review: "noCategory" } },
  { id: "to-from-joint", when: { mentionsAll: ["me", "partner"] }, then: { kind: "Move" } },
  { id: "salary", when: { name: "employer", direction: "in" }, then: { kind: "Earn", category: "Salary" } },
  { id: "own-account", when: { mentionsAny: ["me"] }, then: { kind: "Move" } },
  { id: "partner-in", when: { mentionsAny: ["partner"], direction: "in" }, then: { kind: "Move", to: "person", review: true, about: "person-in" } },
  { id: "partner-out", when: { mentionsAny: ["partner"] }, then: { kind: "Spend", review: true, about: "person-out" } },
  { id: "friend-in", when: { name: "robin", direction: "in" }, then: { kind: "Spend", review: true, about: "person-in" } },
  { id: "friend-out", when: { name: "robin" }, then: { kind: "Spend", review: true, about: "person-out" } },
  { id: "money-in", when: { direction: "in" }, then: { kind: "Spend", category: "@merchant", review: "noCategory" } },
  { id: "money-out", when: {}, then: { kind: "Spend", category: "@merchant", review: "noCategory" } },
];

const line = (l: Line, i: number) => ({ importId: l.id ?? `line-${i}`, account: l.account, date: l.date, name: l.name, amount: l.amount, currency: "EUR", fee: 0, bankType: "", notes: "" });
export const importable = (lines: Line[]) => lines.map(line);

export async function home(today = "2026-12-31", id?: () => string) {
  let day = today;
  const tally = createTally({ store: memoryStore(), today: () => day, ...(id ? { id } : {}) });
  await tally.tell({
    accounts: [{ name: "Main" }, { name: "Spare" }, { name: "Joint", joint: true, share: 0.5 }, { name: "Vault", kind: "savings" }],
    categories: ["Shopping", "Food", "Housing", "Salary"],
    rules: RULES,
    categoryRules: [{ pattern: "shop", category: "Shopping" }, { pattern: "cafe|grocer", category: "Food" }, { pattern: "landlord", category: "Housing" }],
  });
  await tally.people.create({ name: "Matti", relation: "me", aliases: [ME] });
  const partner = (await tally.people.create({ name: "Liisa", relation: "partner", aliases: [PARTNER] })).id;
  const friend = (await tally.people.create({ name: "Robin", relation: "friend", aliases: [FRIEND] })).id;
  /** One sync on `on`: what the banks had by then. */
  const sync = async (lines: ReturnType<typeof importable>, on = day) => {
    day = on;
    const got = await tally.import(lines);
    if (got.errors.length || got.unread.length) throw new Error(JSON.stringify(got));
    await tally.run();
  };
  return { tally, partner, friend, sync };
}

/** What everything comes to, all months together. */
export async function sums(tally: Tally) {
  const { months } = await tally.report();
  const all = (k: "spending" | "income" | "saved" | "laidOut" | "waiting") => Math.round(months.reduce((s, m) => s + m[k], 0) * 100) / 100 + 0;
  return { spent: all("spending"), earned: all("income"), saved: all("saved"), withOthers: all("laidOut"), waiting: all("waiting") };
}
