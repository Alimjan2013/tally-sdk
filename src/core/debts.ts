/**
 * What people owe you, as its own ledger (person "debt" judgments). Not tied to trips or gifts:
 * a shared dinner, a trip, a loan to your partner all land here the same way.
 *
 * - Split a row you paid for: the row's share drops to your part (so every total stays your net
 *   cost) and each other person gets a `split` entry for their part.
 * - Money between you and a person (they pay you back, you lend or pay them) is a Move with them (to = "person"):
 *   it counts 0 in your totals and only moves their balance (`repaid` / `lent`).
 * - A balance is the sum of a person's live entries: > 0 they owe you, < 0 you owe them.
 * - Money that won't come back (a deposit returned only in part, a part a friend never pays) is
 *   `forgiven`: it clears their balance and becomes your cost on the row you paid it from, so every
 *   total stays a sum of rows.
 *
 * Settle-up (an engine step): money in that names a person who owes you, or is exactly what one
 * person owes, becomes their repayment. Undo puts the row back as it was.
 */
import { addDays } from "./util";
import { r2 } from "./util";
import { judge, type Loaded } from "./view";
import { setRow } from "./row-change";
import type { Change } from "./store";
import type { StepContext } from "./steps/context";
import type { Maker } from "./project";
import { bankText, type Txn } from "./report";
import { PERSON } from "./types";
import { personIn } from "./names";
import type { Person } from "./people";
import { isJoint } from "./accounts";
import { accountsFrom } from "./know";

export const DEBT_KINDS = ["split", "lent", "repaid", "manual", "forgiven"] as const;
export type DebtKind = (typeof DEBT_KINDS)[number];

export interface Debt {
  id: string;
  personId: string;
  txnId: string | null;
  kind: DebtKind;
  /** > 0: they owe you more. < 0: they owe you less (or you owe them). */
  amount: number;
  /** split only: their parts of the row. */
  weight: number | null;
  source: "auto" | "you";
  note: string;
  /** The row's date, or when you wrote it down. */
  date: string;
  /** The row's name, or your note. */
  name: string;
  /** The row's full amount (EUR), for context. */
  rowAmount: number | null;
}

export interface Balance {
  personId: string;
  name: string;
  /** > 0: they owe you. < 0: you owe them. */
  owes: number;
  entries: Debt[];
}

const cents = (n: number) => Math.round(n * 100);

/** Everyone's balance with their entries (newest first). People with no entries are left out. */
export function balances(people: Pick<Person, "id" | "name">[], debts: Debt[]): Balance[] {
  const by = new Map<string, Debt[]>();
  for (const d of debts) (by.get(d.personId) ?? by.set(d.personId, []).get(d.personId)!).push(d);
  return [...by]
    .map(([personId, entries]) => ({
      personId,
      name: people.find((p) => p.id === personId)?.name ?? "Someone",
      owes: r2(entries.reduce((s, d) => s + d.amount, 0)),
      entries: entries.sort((a, b) => b.date.localeCompare(a.date) || b.amount - a.amount),
    }))
    .sort((a, b) => b.owes - a.owes);
}

/**
 * Each person's part of a row of `total` euros, by weight, in cents. You keep the rest
 * (any rounding cent stays with you). Rounding never hands out more than the row cost, so your
 * part is never below 0; with no weight of your own, the others share every cent between them.
 */
export function splitParts(total: number, people: { personId: string; weight: number }[], myWeight: number) {
  const weights = [myWeight, ...people.map((p) => p.weight)];
  if (weights.some((w) => !Number.isFinite(w) || w < 0)) throw new Error("Each weight must be a number, 0 or more.");
  const all = weights.reduce((s, w) => s + w, 0);
  if (!(all > 0)) throw new Error("At least one weight must be above 0.");
  const sign = total < 0 ? -1 : 1;
  const whole = Math.abs(cents(total));
  const got = people.map((p) => sign * Math.round(((total * p.weight) / all) * 100));
  const target = myWeight > 0 ? Math.min(whole, got.reduce((s, c) => s + c, 0)) : whole;
  // Move the extra or missing cents one at a time, biggest weight first (ties: list order).
  const order = people.map((p, i) => i).sort((a, b) => people[b].weight - people[a].weight || a - b);
  for (let diff = got.reduce((s, c) => s + c, 0) - target, k = 0; diff !== 0 && order.length; k++) {
    const i = order[k % order.length];
    if (diff > 0 && got[i] === 0) continue;
    got[i] -= Math.sign(diff);
    diff -= Math.sign(diff);
  }
  const parts = people.map((p, i) => ({ ...p, amount: (sign * got[i]) / 100 + 0 }));
  const mine = (sign * (whole - got.reduce((s, c) => s + c, 0))) / 100 + 0;
  // Unrounded, so myAmount (amount × share, rounded to the cent) gives back exactly `mine`: a share cut to
  // 4 decimals lost up to 11 cents on a 3,000 € row.
  return { parts, mine, share: total ? (sign * (whole - got.reduce((s, c) => s + c, 0))) / (sign * whole) : 1 };
}

// ---------- matching money in to a person ----------

export type Match = { personId: string; personName: string; confidence: number; reason: string } | { ambiguous: true } | null;

/** The first day money from this person can pay back what they owe: a week before their oldest debt. */
export function owingSince(b: Balance): string | null {
  const dates = b.entries.filter((d) => d.amount > 0 && d.kind !== "repaid").map((d) => d.date).sort();
  return dates.length ? addDays(dates[0], -7) : null;
}

/**
 * Who this money in pays back. A bank text that names exactly one person who owes you decides;
 * with no name, it must be exactly one person's balance (or exactly one of their open parts).
 * Money from before someone owed you anything never counts (a week's grace for paying ahead).
 */
export function matchMoneyIn(row: Pick<Txn, "date" | "amountHome" | "name" | "bankName">, people: Pick<Person, "id" | "name" | "aliases">[], bals: Balance[]): Match {
  if (row.amountHome == null || row.amountHome <= 0) return null;
  const owing = bals.filter((b) => b.owes > 0 && (owingSince(b) ?? "9999") <= row.date);
  if (!owing.length) return null;
  const text = bankText(row);
  const named = people.filter((p) => personIn(text, p));
  const namedOwing = owing.filter((b) => named.some((p) => p.id === b.personId));
  if (namedOwing.length === 1) {
    const b = namedOwing[0];
    return { personId: b.personId, personName: b.name, confidence: 0.97, reason: `The bank names ${b.name}, who owes you ${b.owes.toFixed(2)}` };
  }
  if (named.length) return namedOwing.length > 1 ? { ambiguous: true } : null;
  const want = cents(row.amountHome);
  const exact = owing.filter((b) => cents(b.owes) === want);
  if (exact.length === 1) return { personId: exact[0].personId, personName: exact[0].name, confidence: 0.9, reason: `Exactly what ${exact[0].name} owed you` };
  if (exact.length > 1) return { ambiguous: true };
  const parts = owing.filter((b) => b.entries.some((d) => d.kind === "split" && cents(d.amount) === want));
  if (parts.length === 1) return { personId: parts[0].personId, personName: parts[0].name, confidence: 0.9, reason: `Exactly ${parts[0].name}'s part of a cost you split` };
  return parts.length > 1 ? { ambiguous: true } : null;
}

/** A debt entry: a judgment about a person (field "debt"). */
export const debtJudgment = (personId: string, value: Record<string, unknown>, by: Maker, batch?: string, o: { confidence?: number | null; reason?: string } = {}) =>
  judge({ subject: "person", id: personId, field: "debt", value, by, batch: batch ?? null, ...o });

export interface SettleResult {
  checked: number;
  settled: number;
  ambiguous: number;
}

/**
 * The engine's settle-up step. Money in from the last five months, still open or filed as a
 * payback, that pays back someone who owes you becomes a Move with them, against their balance.
 * Never the joint account, salary or other filed income; a row you or an undo decided is left alone.
 */
export function settleStep(l: Loaded, ctx: Pick<StepContext, "id" | "today">): { summary: SettleResult; changes: Change[][] } {
  const out: SettleResult = { checked: 0, settled: 0, ambiguous: 0 };
  const changes: Change[][] = [];
  if (!l.debts.length) return { summary: out, changes };
  const bals = balances(l.people, l.debts);
  if (!bals.some((b) => b.owes > 0)) return { summary: out, changes };
  const touched = new Set<string>();
  const yours = new Set<string>();
  for (const j of l.core.judgments) {
    if (j.subjectType === "person" && j.field === "debt" && !j.undone && j.value?.txn) touched.add(j.value.txn);
    if (j.subjectType === "fact" && j.by === "settle" && j.undone) touched.add(j.subjectId);
    if (j.subjectType === "fact" && j.by === "you" && j.batch && !j.undone) yours.add(j.subjectId);
    // A row in a shared event belongs to the event (core/steps/groups.ts), not to one person's balance.
    if (j.subjectType === "fact" && j.field === "shared" && !j.undone && l.current("fact", j.subjectId, "shared")?.value) touched.add(j.subjectId);
  }
  const since = addDays(ctx.today, -150);
  const accounts = accountsFrom(l.things);
  const rows = l.rows
    .filter((t) => t.date >= since && (t.amountHome ?? 0) > 0 && !isJoint(t.account, accounts) && !touched.has(t.id) && !t.matched)
    .filter((t) => t.needsReview || t.kind === "Spend" || (t.kind === "Move" && t.to === PERSON))
    .filter((t) => (t.kind === "Move" && t.to === PERSON) || !yours.has(t.id))
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  for (const t of rows) {
    out.checked++;
    const m = matchMoneyIn(t, l.people, bals);
    if (!m) continue;
    if ("ambiguous" in m) {
      out.ambiguous++;
      continue;
    }
    const batch = ctx.id();
    const o = { confidence: m.confidence, reason: m.reason };
    changes.push([debtJudgment(m.personId, { kind: "repaid", amount: r2(-t.amountHome!), txn: t.id }, "settle", batch, o), ...setRow(l, t, { kind: "Move", to: PERSON, category: null, review: null }, "settle", { batch, ...o })]);
    const b = bals.find((x) => x.personId === m.personId)!;
    b.owes = r2(b.owes - t.amountHome!);
    out.settled++;
  }
  return { summary: out, changes };
}

/** A trip's (or any set of rows') split: what each person's part of those rows was. */
export function partsFor(rowIds: Set<string>, debts: Debt[], people: Pick<Person, "id" | "name">[]) {
  const by = new Map<string, number>();
  for (const d of debts) if (d.kind === "split" && d.txnId && rowIds.has(d.txnId)) by.set(d.personId, (by.get(d.personId) ?? 0) + d.amount);
  return [...by].map(([personId, amount]) => ({ personId, name: people.find((p) => p.id === personId)?.name ?? "Someone", amount: r2(amount) }));
}
