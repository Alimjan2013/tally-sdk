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
 * Settle-up (an engine step): money in that names a person who owes you about that much becomes their
 * repayment. Undo puts the row back as it was. An equal amount with no name, or far more than they owe, is
 * only suggested. Money out to a person you owe is you paying it back in the same way, up to what you owe.
 */
import { addDays, toCents as cents, r2 } from "./util";
import { judge, judgeFields, type Loaded } from "./view";
import { setRow } from "./row-change";
import type { Change } from "./store";
import type { StepContext } from "./steps/context";
import type { Maker } from "./project";
import { bankText, isExpense, myAmount, type Txn } from "./report";
import { PERSON } from "./types";
import { namedOn } from "./names";
import type { Person } from "./people";
import { isJoint } from "./accounts";
import { about, DEFAULT_CURRENCY, homeCurrency } from "./currency";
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

/** The live debt judgments (entries) a row carries: its split, or the loan or repayment it is. */
export const entriesOn = (l: Pick<Loaded, "core">, txnId: string, kinds: readonly DebtKind[] = DEBT_KINDS) =>
  l.core.judgments.filter((j) => j.subjectType === "person" && j.field === "debt" && !j.undone && !j.proposed && j.value?.txn === txnId && kinds.includes(j.value.kind));

export interface SplitInput {
  people: { personId: string; weight: number }[];
  /** Your parts of the bill. On a joint account: the two of you together (2 when both of you were there). */
  myWeight: number;
  /** With nobody in `people`: your share of the row again. Default: your share of its account. */
  share?: number;
}

/** A row's split as it stands, ready to show in a form or to split with again. */
export interface RowSplit extends SplitInput {
  people: { personId: string; weight: number; amount: number }[];
  /** Your part, in your home currency (signed like theirs: positive for a cost). */
  mine: number;
}

/**
 * The split a row has, or null. Your weight is not kept, so it is worked out: the roundest number that gives everyone
 * the very same part (a third of 10.00 is 1, not 1.003).
 */
export function splitOf(l: Pick<Loaded, "core" | "rows">, txnId: string): RowSplit | null {
  const t = l.rows.find((r) => r.id === txnId);
  const people = entriesOn(l, txnId, ["split"]).map((j) => ({ personId: j.subjectId, weight: Number(j.value.weight ?? 1), amount: Number(j.value.amount) }));
  if (!t || !people.length) return null;
  const theirs = r2(people.reduce((s, p) => s + p.amount, 0));
  const total = -(t.amountHome ?? 0);
  // What was left for you, or for the two of you on a joint account.
  const ours = r2(total - theirs);
  const exact = theirs ? Math.max(0, (people.reduce((s, p) => s + p.weight, 0) * ours) / theirs) : 1;
  const same = (w: number) => {
    if (!(w > 0) && ours) return false;
    return splitParts(total, people, w).parts.every((p, i) => cents(p.amount) === cents(people[i]!.amount));
  };
  const myWeight = [0, 1, 2, 3].map((d) => Math.round(exact * 10 ** d) / 10 ** d).find(same) ?? Math.round(exact * 1000) / 1000;
  return { people, myWeight, mine: -myAmount(t) + 0 };
}

// ---------- matching money in to a person ----------

export type Match = { personId: string; personName: string; confidence: number; reason: string } | { ambiguous: true } | null;

/** The first day money from this person can pay back what they owe: a week before their oldest debt. */
export function owingSince(b: Balance): string | null {
  const dates = b.entries.filter((d) => d.amount > 0 && d.kind !== "repaid").map((d) => d.date).sort();
  return dates.length ? addDays(dates[0], -7) : null;
}

/** From here on settle-up books a repayment itself; below it, it is a suggestion you answer in the Inbox. */
export const SETTLE_SURE = 0.9;
/** People round up: this much above what they owe is still paying it back. More is something else too. */
const roundedUp = (owes: number, paid: number, home: string) => paid <= owes + Math.max(about(5, home), owes * 0.1);

/**
 * Who this money in pays back. A bank text that names exactly one person who owes you decides (or the bank's own
 * note beside it: a payment app's row has the app as its text and the payer in the note);
 * with no name, it must be exactly one person's balance (or exactly one of their open parts).
 * Only a named person paying about what they owe is sure: an equal amount alone can be a shop's refund, and
 * much more than they owe can be for something else.
 * Money from before someone owed you anything never counts (a week's grace for paying ahead).
 */
export function matchMoneyIn(row: Pick<Txn, "date" | "amountHome" | "name" | "bankName">, people: Pick<Person, "id" | "name" | "aliases">[], bals: Balance[], bankNotes = "", home = DEFAULT_CURRENCY): Match {
  if (row.amountHome == null || row.amountHome <= 0) return null;
  const owing = bals.filter((b) => b.owes > 0 && (owingSince(b) ?? "9999") <= row.date);
  if (!owing.length) return null;
  const named = namedOn(bankText(row), bankNotes, people);
  const namedOwing = owing.filter((b) => named.some((p) => p.id === b.personId));
  if (namedOwing.length === 1) {
    const b = namedOwing[0];
    const reason = `The bank names ${b.name}, who owes you ${b.owes.toFixed(2)}`;
    return { personId: b.personId, personName: b.name, ...(roundedUp(b.owes, row.amountHome, home) ? { confidence: 0.97, reason } : { confidence: 0.6, reason: `${reason}, but this is more` }) };
  }
  if (named.length) return namedOwing.length > 1 ? { ambiguous: true } : null;
  const want = cents(row.amountHome);
  const exact = owing.filter((b) => cents(b.owes) === want);
  if (exact.length === 1) return { personId: exact[0].personId, personName: exact[0].name, confidence: 0.7, reason: `Exactly what ${exact[0].name} owed you` };
  if (exact.length > 1) return { ambiguous: true };
  const parts = owing.filter((b) => b.entries.some((d) => d.kind === "split" && cents(d.amount) === want));
  if (parts.length === 1) return { personId: parts[0].personId, personName: parts[0].name, confidence: 0.7, reason: `Exactly ${parts[0].name}'s part of a cost you split` };
  return parts.length > 1 ? { ambiguous: true } : null;
}

/**
 * Whom you pay back with this money out: the one person it names, when you owe them that much. People round up, so a little
 * more is still that; much more is something else too, and yours to say.
 */
function matchMoneyOut(row: Pick<Txn, "date" | "amountHome" | "name" | "bankName">, people: Pick<Person, "id" | "name" | "aliases">[], bals: Balance[], bankNotes: string): Match {
  const named = namedOn(bankText(row), bankNotes, people);
  const b = named.length === 1 ? bals.find((x) => x.personId === named[0]!.id && x.owes < 0) : undefined;
  if (!b || -row.amountHome! > -b.owes * 1.1 || !b.entries.some((d) => d.amount < 0 && d.date <= row.date)) return null;
  return { personId: b.personId, personName: b.name, confidence: 0.97, reason: `The bank names ${b.name}, whom you owe ${(-b.owes).toFixed(2)}` };
}

/** A debt entry: a judgment about a person (field "debt"). */
export const debtJudgment = (personId: string, value: Record<string, unknown>, by: Maker, batch?: string, o: { confidence?: number | null; reason?: string; proposed?: boolean } = {}) =>
  judge({ subject: "person", id: personId, field: "debt", value, by, batch: batch ?? null, ...o });

/** The whole balance, or one cost you laid out or split with them that is still within it. */
const owesExactly = (b: Balance, paid: number) =>
  cents(b.owes) === cents(paid) || (paid <= b.owes && b.entries.some((d) => d.amount > 0 && cents(d.amount) === cents(paid)));

export interface SettleResult {
  checked: number;
  settled: number;
  /** Waiting in the Inbox for your yes. */
  suggested: number;
  ambiguous: number;
}

/**
 * The engine's settle-up step. Money in from the last five months, still open or filed as a
 * payback, that pays back someone who owes you becomes a Move with them, against their balance.
 * Income a rule filed counts only when it names them and is exactly what they owe, or one thing they owe (a company
 * paying back a cost next to your salary). Money out to a person that waits for an answer pays back what you owe them.
 * Never the joint account; a row you or an undo decided is left alone.
 */
export function settleStep(l: Loaded, ctx: Pick<StepContext, "id" | "today">, skip: ReadonlySet<string> = new Set()): { summary: SettleResult; changes: Change[][] } {
  const out: SettleResult = { checked: 0, settled: 0, suggested: 0, ambiguous: 0 };
  const changes: Change[][] = [];
  if (!l.debts.length) return { summary: out, changes };
  const bals = balances(l.people, l.debts);
  if (!bals.some((b) => b.owes)) return { summary: out, changes };
  const touched = new Set<string>(skip);
  const yours = new Set<string>();
  for (const j of l.core.judgments) {
    if (j.subjectType === "person" && j.field === "debt" && !j.undone && j.value?.txn) touched.add(j.value.txn);
    if (j.subjectType === "fact" && j.by === "settle" && j.undone) touched.add(j.subjectId);
    if (j.subjectType === "fact" && j.by === "you" && j.field === "kind" && j.batch && !j.undone) yours.add(j.subjectId);
    // A row in a shared event belongs to the event (core/steps/groups.ts), not to one person's balance.
    if (j.subjectType === "fact" && j.field === "shared" && !j.undone && l.current("fact", j.subjectId, "shared")?.value) touched.add(j.subjectId);
  }
  const since = addDays(ctx.today, -150);
  const accounts = accountsFrom(l.things);
  const home = homeCurrency(l.things);
  const rows = l.rows
    .filter((t) => t.date >= since && !!t.amountHome && !isJoint(t.account, accounts) && !touched.has(t.id) && !t.matched)
    .filter((t) => t.amountHome! > 0 || (t.needsReview && isExpense(t) && t.share === 1))
    .filter((t) => t.needsReview || t.kind === "Spend" || t.kind === "Earn" || (t.kind === "Move" && t.to === PERSON))
    .filter((t) => (t.kind === "Move" && t.to === PERSON) || !yours.has(t.id))
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const bankNotes = new Map(l.core.facts.map((f) => [f.id, f.data.bankNotes]));
  for (const t of rows) {
    out.checked++;
    const note = bankNotes.get(t.id) ?? "";
    const m = t.amountHome! > 0 ? matchMoneyIn(t, l.people, bals, note, home) : matchMoneyOut(t, l.people, bals, note);
    if (!m) continue;
    // An employer's rule files all its money as income: only a payment of exactly what it owes you is an expense paid back, not pay.
    if (t.kind === "Earn" && !t.needsReview && !("personId" in m && m.confidence >= SETTLE_SURE && owesExactly(bals.find((b) => b.personId === m.personId)!, t.amountHome!))) continue;
    if ("ambiguous" in m) {
      out.ambiguous++;
      continue;
    }
    const batch = ctx.id();
    const o = { confidence: m.confidence, reason: m.reason };
    if (m.confidence < SETTLE_SURE) {
      // Not sure: asked, when the row is a question anyway. What a rule or you already filed stays as it is.
      if (!t.needsReview && t.kind === "Spend") continue;
      changes.push([debtJudgment(m.personId, { kind: "repaid", amount: r2(-t.amountHome!), txn: t.id }, "settle", batch, { ...o, proposed: true }), ...judgeFields({ id: t.id, by: "settle", batch, proposed: true, ...o }, { kind: "Move", to: PERSON })]);
      out.suggested++;
      continue;
    }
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
