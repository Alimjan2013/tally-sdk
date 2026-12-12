/**
 * What people owe you, as its own ledger (person "debt" judgments). Not tied to trips or gifts:
 * a shared dinner, a trip, a loan to your partner all land here the same way.
 *
 * - Split a row you paid for: the row's share drops to your part (so every total stays your net
 *   cost) and each other person gets a `split` entry for their part.
 * - Money between you and a person (they pay you back, you lend or pay them) is a Move with them (to = "person"):
 *   it counts 0 in your totals and only moves their balance (`repaid` / `lent`).
 * - A balance is the sum of a person's live entries: > 0 they owe you, < 0 you owe them.
 *
 * Settle-up (an engine step): money in that names a person who owes you, or is exactly what one
 * person owes, becomes their repayment. Undo puts the row back as it was.
 */
import { addDays } from "./util";
import { r2 } from "./util";
import type { Db } from "./db/client";
import { load, write, type Loaded } from "./db/core";
import { judge, undoBatch, undoJudgment } from "./view";
import { setRow } from "./db/row-change";
import type { Maker } from "./project";
import { bankText, type Txn } from "./report";
import { PERSON } from "./types";
import { personIn, type Person } from "./people";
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
 * (any rounding cent stays with you).
 */
export function splitParts(total: number, people: { personId: string; weight: number }[], myWeight: number) {
  const all = myWeight + people.reduce((s, p) => s + p.weight, 0);
  const parts = people.map((p) => ({ ...p, amount: r2((total * p.weight) / all) }));
  const mine = r2(total - parts.reduce((s, p) => s + p.amount, 0));
  return { parts, mine, share: total ? Math.round((mine / total) * 10000) / 10000 : 1 };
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
export function matchMoneyIn(row: Pick<Txn, "date" | "amountEur" | "name" | "bankName">, people: Pick<Person, "id" | "name" | "aliases">[], bals: Balance[]): Match {
  if (row.amountEur == null || row.amountEur <= 0) return null;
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
  const want = cents(row.amountEur);
  const exact = owing.filter((b) => cents(b.owes) === want);
  if (exact.length === 1) return { personId: exact[0].personId, personName: exact[0].name, confidence: 0.9, reason: `Exactly what ${exact[0].name} owed you` };
  if (exact.length > 1) return { ambiguous: true };
  const parts = owing.filter((b) => b.entries.some((d) => d.kind === "split" && cents(d.amount) === want));
  if (parts.length === 1) return { personId: parts[0].personId, personName: parts[0].name, confidence: 0.9, reason: `Exactly ${parts[0].name}'s part of a cost you split` };
  return parts.length > 1 ? { ambiguous: true } : null;
}

// ---------- on the core model: each entry is a judgment about a person (field "debt") ----------

export async function listDebts(db: Db): Promise<Debt[]> {
  return [...(await load(db)).debts].sort((a, b) => b.date.localeCompare(a.date));
}

export interface SplitInput {
  people: { personId: string; weight: number }[];
  myWeight: number;
}

const debtJudgment = (personId: string, value: Record<string, unknown>, by: Maker, batch?: string, o: { confidence?: number | null; reason?: string } = {}) =>
  judge({ subject: "person", id: personId, field: "debt", value, by, batch: batch ?? null, ...o });

/** The live debt judgments (entries) on a row. */
const entriesOn = (l: Loaded, txnId: string, kinds: DebtKind[]) =>
  l.core.judgments.filter((j) => j.subjectType === "person" && j.field === "debt" && !j.undone && !j.proposed && j.value?.txn === txnId && kinds.includes(j.value.kind));

/**
 * Split a cost you paid with these people. Replaces any split the row had; an empty list makes the
 * row all yours again. The row's share becomes your part, so your totals show only what it cost you.
 */
export async function splitRow(db: Db, txnId: string, input: SplitInput) {
  const l = await load(db);
  const t = l.rows.find((r) => r.id === txnId);
  if (!t) throw new Error("No such row.");
  if (t.kind !== "Spend" || !((t.amountEur ?? 0) < 0)) throw new Error("Only a cost you paid can be split.");
  const total = -t.amountEur!;
  const { parts, share } = input.people.length ? splitParts(total, input.people, input.myWeight) : { parts: [], share: 1 };
  await write(db, [
    ...entriesOn(l, txnId, ["split"]).map((j) => undoJudgment(j.id)),
    ...parts.map((p) => debtJudgment(p.personId, { kind: "split", amount: p.amount, weight: p.weight, txn: txnId }, "you")),
    ...setRow(l, t, { share }, "you"),
  ]);
  return { share, parts };
}

/**
 * Say a row is money between you and this person (they paid you back, you lent or paid them).
 * The row becomes a Move with that person (counts 0) and moves their balance by the row's amount.
 * One decision: taking the entry back puts the row back as it was.
 */
export async function assignRow(db: Db, txnId: string, personId: string, source: "you" | "auto" = "you") {
  const l = await load(db);
  const t = l.rows.find((r) => r.id === txnId);
  if (!t || t.amountEur == null || t.amountEur === 0) throw new Error("No such row.");
  if ((t.kind === "Spend" || t.kind === "Earn" || (t.to && t.to !== PERSON)) && entriesOn(l, txnId, ["split"]).length) throw new Error("That row is a split cost; take the split off first.");
  if (!l.people.some((p) => p.id === personId)) throw new Error("No such person.");
  const owes = l.debts.filter((d) => d.personId === personId).reduce((s, d) => s + d.amount, 0);
  const kind: DebtKind = t.amountEur < 0 && owes >= 0 ? "lent" : "repaid";
  const batch = crypto.randomUUID();
  const by: Maker = source === "auto" ? "settle" : "you";
  await write(db, [
    ...entriesOn(l, txnId, ["repaid", "lent"]).map((j) => undoJudgment(j.id)),
    debtJudgment(personId, { kind, amount: r2(-t.amountEur), txn: txnId }, by, batch),
    ...setRow(l, t, { kind: "Move", to: PERSON, category: null, review: null }, by, { batch }),
  ]);
  return { id: debtIdOf(await load(db), batch)!, kind };
}

const debtIdOf = (l: Loaded, batch: string) => l.core.judgments.find((j) => j.batch === batch && j.field === "debt")?.id ?? null;

/** Write down something owed with no bank row (amount > 0: they owe you; < 0: you owe them). */
export async function addManual(db: Db, personId: string, amount: number, note: string) {
  const batch = crypto.randomUUID();
  await write(db, [debtJudgment(personId, { kind: "manual", amount: r2(amount), note }, "you", batch)]);
  return { id: debtIdOf(await load(db), batch)! };
}

/**
 * Take an entry back. A split comes off that row for this person (your share goes up again);
 * a repayment is undone with its decision, so its row is back as it was.
 */
export async function removeDebt(db: Db, id: string): Promise<{ decision: string | null }> {
  const l = await load(db);
  const j = l.core.judgments.find((x) => x.subjectType === "person" && x.field === "debt" && (x.id === id || x.value?.id === id));
  if (!j) throw new Error("No such entry.");
  if (j.undone) throw new Error("Already taken back.");
  const txn: string | null = j.value.txn ?? null;
  if (j.value.kind === "split" && txn) {
    const all = entriesOn(l, txn, ["split"]);
    const rest = all.filter((x) => x.id !== j.id);
    const w = all.reduce((s, x) => s + Number(x.value.weight ?? 0), 0);
    const t = l.rows.find((r) => r.id === txn)!;
    // Your weight is whatever made your share: share = mine / (mine + others).
    const myWeight = t.share >= 1 || !w ? 1 : Math.round(((t.share * w) / (1 - t.share)) * 1000) / 1000;
    await splitRow(db, txn, { people: rest.map((x) => ({ personId: x.subjectId, weight: Number(x.value.weight) })), myWeight });
    return { decision: null };
  }
  if (j.batch) {
    await write(db, [undoBatch(j.batch)]);
    return { decision: j.by === "settle" ? j.batch : null };
  }
  await write(db, [undoJudgment(j.id)]);
  return { decision: null };
}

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
export async function settleRepayments(db: Db, today = new Date().toISOString().slice(0, 10)): Promise<SettleResult> {
  const out: SettleResult = { checked: 0, settled: 0, ambiguous: 0 };
  const l = await load(db);
  if (!l.debts.length) return out;
  const bals = balances(l.people, l.debts);
  if (!bals.some((b) => b.owes > 0)) return out;
  const touched = new Set<string>();
  const yours = new Set<string>();
  for (const j of l.core.judgments) {
    if (j.subjectType === "person" && j.field === "debt" && !j.undone && j.value?.txn) touched.add(j.value.txn);
    if (j.subjectType === "fact" && j.by === "settle" && j.undone) touched.add(j.subjectId);
    if (j.subjectType === "fact" && j.by === "you" && j.batch && !j.undone) yours.add(j.subjectId);
  }
  const since = addDays(today, -150);
  const accounts = accountsFrom(l.things);
  const rows = l.rows
    .filter((t) => t.date >= since && (t.amountEur ?? 0) > 0 && !isJoint(t.account, accounts) && !touched.has(t.id) && !t.matched)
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
    const batch = crypto.randomUUID();
    const o = { confidence: m.confidence, reason: m.reason };
    await write(db, [debtJudgment(m.personId, { kind: "repaid", amount: r2(-t.amountEur!), txn: t.id }, "settle", batch, o), ...setRow(l, t, { kind: "Move", to: PERSON, category: null, review: null }, "settle", { batch, ...o })]);
    const b = bals.find((x) => x.personId === m.personId)!;
    b.owes = r2(b.owes - t.amountEur!);
    out.settled++;
  }
  return out;
}

/** A trip's (or any set of rows') split: what each person's part of those rows was. */
export function partsFor(rowIds: Set<string>, debts: Debt[], people: Pick<Person, "id" | "name">[]) {
  const by = new Map<string, number>();
  for (const d of debts) if (d.kind === "split" && d.txnId && rowIds.has(d.txnId)) by.set(d.personId, (by.get(d.personId) ?? 0) + d.amount);
  return [...by].map(([personId, amount]) => ({ personId, name: people.find((p) => p.id === personId)?.name ?? "Someone", amount: r2(amount) }));
}

/** Split every cost in a trip the same way. Rows already split differently are redone. */
export async function splitTrip(db: Db, tripId: string, input: SplitInput) {
  const rows = (await load(db)).rows.filter((t) => t.trip === tripId && t.kind === "Spend" && (t.amountEur ?? 0) < 0).sort((a, b) => a.date.localeCompare(b.date));
  for (const r of rows) await splitRow(db, r.id, input);
  return { rows: rows.length };
}
