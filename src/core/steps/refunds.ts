/**
 * Money a shop gave back. It takes off what you spent there, which is only right when the payment it gives back is in
 * the same books: paid from another account, or before tally had this one, it would take off a cost nobody counted.
 */
import { isJoint } from "../accounts";
import { about, homeCurrency } from "../currency";
import { debtJudgment, entriesOn, splitOf, splitParts } from "../debts";
import { ownShare } from "../joint";
import { knowFrom } from "../know";
import { namedOn } from "../names";
import { peopleOf } from "../merged";
import type { Core, Fact } from "../project";
import { bankText, isExpense, isPayback, isProcessor, isTransfer, merchantKey, sameMerchantKey, type Txn } from "../report";
import { setRow } from "../row-change";
import { categorize } from "../rule-engine";
import { rawOf } from "../rules";
import type { Change } from "../store";
import type { LedgerRow, RawRow } from "../types";
import { daysBefore, toCents } from "../util";
import { undoBatch, type Loaded } from "../view";
import { without } from "../undo";
import type { StepContext } from "./context";
import { inSharedEvent } from "./groups";

/** Smaller amounts aren't worth a question: they take off what you spent, as the rules filed them. */
const ASK_FROM = 20;
/** A bank can book the purchase a few days after the refund. */
const LATE = 4;
/** The rate moves between buying and giving back. */
const RATE = 1.1;
/** Banks say on the line itself that it is one. */
const REFUND_TYPE = /refund|退款/i;
export const NO_PURCHASE = "No payment to this shop on this account: what is it a refund of?";

/**
 * Asks about a refund your rules were sure of when no payment to that shop on the same account can be what it gives back.
 * Until you answer it counts as nothing. Into the joint account, where money in is otherwise one of you topping it up, only
 * what is surely a shop's: the bank calls it a refund, or you paid that shop from another account.
 * Only for a line that is being decided now: what was filed before stays as it is.
 */
export function refundCheck(core: Core, facts: Fact[], eurOf: (id: string) => number | null | undefined): (f: Fact, r: LedgerRow) => LedgerRow {
  const know = knowFrom(core.things);
  const people = peopleOf(core.things);
  const least = toCents(about(ASK_FROM, homeCurrency(core.things)));
  let paid: { key: string; row: RawRow }[] | undefined;
  const payments = () => (paid ??= facts.map((f) => rawOf(f, eurOf(f.id))).flatMap((row) => (row.amount < 0 ? [{ key: merchantKey(row.name), row }] : [])));
  /** Together they are about as much at least, in its own currency or in yours: one refund can be of several purchases. */
  const covers = (list: RawRow[], back: RawRow) => {
    const sum = (of: (x: RawRow) => number) => -list.reduce((s, x) => s + toCents(of(x)), 0) * RATE;
    return sum((x) => (x.currency === back.currency ? x.amount : 0)) >= toCents(back.amount) || sum((x) => x.amountHome ?? 0) >= toCents(back.amountHome!);
  };
  const equal = (x: RawRow, back: RawRow) => (x.currency === back.currency && toCents(x.amount) === -toCents(back.amount)) || toCents(x.amountHome ?? 0) === -toCents(back.amountHome!);
  return (f, r) => {
    const back = rawOf(f, eurOf(f.id));
    if (r.needsReview || r.about || !(back.amount > 0) || !(r.amountHome! > 0) || toCents(r.amountHome!) < least) return r;
    const key = merchantKey(back.name);
    const until = daysBefore(f.date, -LATE);
    // A payment app's name is on everyone's payments, so there only the same amount says it is the same purchase.
    const from = (list: { key: string; row: RawRow }[]) => (list.some((p) => isProcessor(p.key) || isProcessor(key)) ? list.some((p) => equal(p.row, back)) : covers(list.map((p) => p.row), back));
    const shop = payments().filter((p) => p.row.date <= until && sameMerchantKey(p.key, key));
    if (from(shop.filter((p) => p.row.account === back.account))) return r;
    if (isPayback(r)) return { ...r, needsReview: true, notes: [r.notes, NO_PURCHASE].filter(Boolean).join(" · ") };
    if (!isTransfer(r) || !isJoint(back.account, know.accounts) || namedOn(back.name, back.notes ?? "", people).length) return r;
    return REFUND_TYPE.test(back.bankType) || from(shop) ? { ...r, kind: "Spend", category: categorize(back.name, know), needsReview: true, notes: NO_PURCHASE } : r;
  };
}

/**
 * A refund of a cost you split is split the same way: your part of it takes off what you spent, theirs off what they owe
 * you. Only when it is clear which cost it gives back; a split you change later is followed.
 */
export function splitRefunds(l: Loaded, ctx: Pick<StepContext, "id" | "today">): { ids: Set<string>; changes: Change[][] } {
  const ids = new Set<string>();
  const changes: Change[][] = [];
  const shop = (t: Txn) => !!t.account && !t.about && !inSharedEvent(l, t.id);
  const splits = new Set(l.core.judgments.filter((j) => j.field === "debt" && !j.undone && !j.proposed && j.value?.kind === "split").map((j) => j.value.txn as string));
  if (!splits.size) return { ids, changes };
  const costs = l.rows.filter((t) => shop(t) && isExpense(t) && t.amountHome);
  const left = new Map(costs.map((t) => [t.id, -toCents(t.amountHome!)]));
  const since = daysBefore(ctx.today, 150);
  const backs = l.rows.filter((t) => shop(t) && isPayback(t) && !t.matched).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  for (const back of backs) {
    const key = merchantKey(bankText(back));
    const cents = toCents(back.amountHome!);
    const fits = costs.filter((c) => c.account === back.account && c.date <= back.date && left.get(c.id)! >= cents && sameMerchantKey(merchantKey(bankText(c)), key));
    const exact = fits.filter((c) => left.get(c.id) === cents);
    const pool = exact.length || isProcessor(key) ? exact : fits;
    const cost = pool.sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id))[0];
    if (cost) left.set(cost.id, left.get(cost.id)! - cents);
    const now = entriesOn(l, back.id);
    const mine = now.length > 0 && now.every((j) => j.by === "settle" && j.value.kind === "split");
    if (back.date < since || (now.length && !mine) || l.current("fact", back.id, "share")?.by === "you") continue;
    // You took it back: it stays as you left it.
    if (!now.length && l.core.judgments.some((j) => j.subjectId === back.id && j.by === "settle" && j.field === "share" && j.undone)) continue;
    const how = (c: Txn) => JSON.stringify(splitOf(l, c.id)?.people.map((p) => [p.personId, p.amount / c.amountHome!]) ?? null);
    const split = cost && pool.every((c) => how(c) === how(cost)) && !entriesOn(l, cost.id, ["forgiven"]).length ? splitOf(l, cost.id) : null;
    const batches = mine ? [...new Set(now.map((j) => j.batch!))] : [];
    const old = batches.map(undoBatch);
    if (!split || (back.needsReview && cost!.needsReview)) {
      if (mine) changes.push(old);
      continue;
    }
    const { parts, mine: yours } = splitParts(-back.amountHome!, split.people, split.myWeight);
    if (mine && now.length === parts.length && parts.every((p) => now.some((j) => j.subjectId === p.personId && toCents(j.value.amount) === toCents(p.amount)))) continue;
    const o = { batch: ctx.id(), confidence: 1, reason: `Money back on ${cost!.name}, which you split` };
    ids.add(back.id);
    // As it was before it was split the other way.
    const was = mine ? without(l, batches) : l;
    changes.push([
      ...old,
      ...parts.map((p) => debtJudgment(p.personId, { kind: "split", amount: p.amount, weight: p.weight, txn: back.id }, "settle", o.batch, o)),
      ...setRow(was, was.rows.find((t) => t.id === back.id)!, { share: (yours * ownShare(l, cost!)) / -back.amountHome! + 0, ...(back.needsReview ? { category: cost!.category, review: null } : {}) }, "settle", o),
    ]);
  }
  return { ids, changes };
}
