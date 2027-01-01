import type { Know } from "./rules";
import { matches } from "./rule-engine";
import { isJoint, shareOf } from "./accounts";
import { entriesOn } from "./debts";
import { ownOutflows, topUpsBy } from "./joint";
import { inSharedEvent } from "./steps/groups";
import { DAY, daysBefore, toCents } from "./util";
import { bankText, isExpense, isPayback, isProcessor, isSaving, isTransfer, merchantKey, sameMerchantKey, type Txn } from "./report";
import { PERSON, type Account, type Kind } from "./types";
import { knowFrom } from "./know";
import { setRow } from "./row-change";
import type { StepContext } from "./steps/context";
import type { Change } from "./store";
import type { Loaded } from "./view";

/** The fields matching needs; works for parsed rows and for rows read back from the ledger. */
export interface MatchRow {
  id: string;
  account: Account | null;
  date: string; // YYYY-MM-DD
  amountHome: number | null;
  kind: Kind | null;
  /** Move only: where the money went, when not another row (see isTransfer in report.ts). */
  to?: string | null;
  name: string;
  /** The line as the bank booked it, when in another currency: `fee` is the bank's own, taken out of `amount`. */
  orig?: { amount: number; currency: string; fee: number };
  /** Joint account paying back a shared purchase: an expense, but its other side is an own-account inflow. */
  settlement?: boolean;
  /** That settlement turned out to be a plain move (your own money back, or you said so): its other side is one too. */
  moved?: boolean;
  /** You said what this row is: matching links it and leaves the rest as it is. */
  said?: boolean;
  /** Filed to savings by this step because no other side was there; it can still pair when that side arrives. */
  filed?: boolean;
  /** Without another side it stays a plain move, not filed and not asked: that side can still arrive, or you said that's what it is. */
  leave?: boolean;
  /** The account it went to (or came from), known from the bank's number for it: filed there at once, no rule and no wait. */
  goesTo?: string;
  /** The bank named an account of yours that tally hasn't met: asked once, not guessed. */
  newAccount?: boolean;
  /** Transfer to an account in your own name (not the joint account). */
  toSelf?: boolean;
}

export interface MatchResult {
  /** [outgoing id, incoming id] */
  pairs: [string, string][];
  /** Outgoing transfers with no pair that go to a savings/investment account you don't import. */
  savings: { id: string; to: string }[];
  /** Transfers with no other side found that deserve a look. */
  unmatched: string[];
  /**
   * Incoming ids that pair with a joint-account settlement: you paid a shared
   * purchase personally and took the money back from the joint account. The joint side
   * is already a 50% expense, so this side is a payback (Spend, money in), not a transfer.
   */
  paybacks: string[];
}

/** How far apart the banks may book the two sides of one transfer. */
const WINDOW = 4;

const days = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / DAY;

/** Money out and the same money in, as the banks booked it: equal, or short by the fee taken from the sender. */
export function sameOrig(out: NonNullable<MatchRow["orig"]>, into: NonNullable<MatchRow["orig"]>): boolean {
  const short = -toCents(out.amount) - toCents(into.amount);
  return out.currency === into.currency && (short === 0 || (short > 0 && short === toCents(out.fee)));
}

/**
 * The same money on both sides. In one other currency the amounts themselves say so (less the sender's fee):
 * what each side is worth at home can differ, one by what the money cost you, the other by the day's rate.
 */
function sameMoney(o: MatchRow, i: MatchRow): boolean {
  if (o.orig && i.orig && o.orig.currency === i.orig.currency) return sameOrig(o.orig, i.orig);
  return Math.abs(o.amountHome! + i.amountHome!) <= 0.005;
}

/**
 * Pairs own-account transfers: money out of one account and the same amount into a
 * different account within `windowDays`. Closest dates win.
 *
 * Money arriving in the joint account without a pair is your partner's contribution,
 * so it is never flagged.
 */
export function matchTransfers(rows: MatchRow[], know?: Pick<Know, "unpaired" | "me" | "partner" | "accounts">, windowDays = WINDOW): MatchResult {
  const transfers = rows.filter(
    (r) => (isTransfer(r) || r.settlement) && r.amountHome !== null && r.amountHome !== 0,
  );
  const outs = transfers.filter((r) => r.amountHome! < 0);
  const ins = transfers.filter((r) => r.amountHome! > 0);

  // Every possible pair, best (closest in time) first.
  const candidates: { o: MatchRow; i: MatchRow; gap: number }[] = [];
  for (const o of outs)
    for (const i of ins) {
      if (o.account === i.account) continue;
      if (!sameMoney(o, i)) continue;
      const gap = days(o.date, i.date);
      if (gap <= windowDays) candidates.push({ o, i, gap });
    }
  candidates.sort((a, b) => Number(!!a.o.filed) - Number(!!b.o.filed) || a.gap - b.gap || a.o.date.localeCompare(b.o.date));

  const used = new Set<string>();
  const pairs: [string, string][] = [];
  const paybacks: string[] = [];
  for (const { o, i } of candidates) {
    if (used.has(o.id) || used.has(i.id)) continue;
    used.add(o.id);
    used.add(i.id);
    pairs.push([o.id, i.id]);
    if (o.settlement && !o.moved && !i.said && isTransfer(i)) paybacks.push(i.id);
  }

  // No other side found: your "unpaired" rules say where unimported own money went.
  const savings: MatchResult["savings"] = [];
  for (const r of transfers) {
    if (used.has(r.id) || r.filed || (!r.goesTo && (r.leave || r.amountHome! >= 0)) || r.settlement || !know) continue;
    if (r.goesTo) {
      savings.push({ id: r.id, to: r.goesTo });
      used.add(r.id);
    }
    if (r.goesTo || r.newAccount) continue;
    const asRaw = { account: r.account ?? "", amount: r.amountHome!, bankType: "", name: r.name, notes: "", currency: "" }; // "": the home currency
    // "Names you" means the row goes to an account in your name (toSelf), as transfer matching worked it out.
    const who = { me: { test: () => !!r.toSelf }, partner: know.partner };
    const rule = know.unpaired.find((u) => matches(u.when, asRaw, who, isJoint(r.account, know.accounts)));
    if (!rule?.then.to) continue;
    savings.push({ id: r.id, to: rule.then.to });
    used.add(r.id);
  }

  const unmatched = transfers
    .filter((r) => !used.has(r.id) && !r.filed && !r.leave)
    .filter((r) => !(isJoint(r.account, know?.accounts ?? []) && r.amountHome! > 0))
    // A settlement is already counted as a joint expense; missing its other side is fine
    // when that side (e.g. your partner's account) is not imported.
    .filter((r) => !r.settlement)
    .map((r) => r.id);

  return { pairs, savings, unmatched, paybacks };
}

// ---------- Transfer matching over rows already in the ledger ----------

/** A ledger row as transfer matching sees it, with what is already linked. */
export type MatchCandidate = MatchRow & { linked: boolean; reviewed: boolean; linkedTo: string[] };

/**
 * What transfer matching would change, from the rows alone (any store).
 */
export function planMatch(rows: MatchCandidate[], know?: Know) {
  // Your own name alone (not the joint account) means an account of yours.
  if (know) for (const r of rows) if (!r.toSelf && know.me.test(r.name) && !know.partner.test(r.name)) r.toSelf = true;
  const open = rows.filter((r) => !r.linked);
  const { pairs, savings, unmatched, paybacks } = matchTransfers(open, know);
  const toFlag = unmatched.filter((id) => !open.find((r) => r.id === id)!.reviewed);
  // Settlements linked earlier whose other side is still counted as a plain transfer.
  for (const r of rows)
    if (r.settlement && !r.moved)
      for (const to of r.linkedTo) {
        const other = rows.find((x) => x.id === to);
        if (other && !other.said && isTransfer(other) && !paybacks.includes(other.id)) paybacks.push(other.id);
      }
  const name = (id: string) => {
    const r = rows.find((x) => x.id === id)!;
    return `${r.date} ${r.account} ${r.amountHome} ${r.name}`;
  };
  const summary = {
    checked: open.length,
    alreadyLinked: rows.length - open.length,
    linkedPairs: pairs.length,
    savings: savings.map((x) => `${name(x.id)} -> ${x.to}`),
    flagged: toFlag.length,
    paybacks: paybacks.map(name),
    unmatched: unmatched.map(name),
  };
  return { pairs, savings, toFlag, paybacks, summary };
}

export const PAYBACK_NOTE = "Paid back from the joint account for a shared purchase";

const JOINT_REFUND_NOTE = "Money back on something the joint account paid";

/** Shop money into the joint account is a refund of what it paid there, not one of you topping it up. */
function jointRefunds(l: Loaded, know: Know, from: string): { row: Txn; cost: Txn }[] {
  const joint = l.rows.filter((t) => isJoint(t.account, know.accounts) && t.amountHome);
  const costs = joint.filter((t) => isExpense(t) && t.about !== "settlement");
  const left = new Map(costs.map((t) => [t.id, -toCents(t.amountHome!)]));
  const out: { row: Txn; cost: Txn }[] = [];
  for (const row of joint) {
    if (row.date < from || row.amountHome! < 0 || !isTransfer(row) || l.current("fact", row.id, "kind")?.by === "you") continue;
    const text = bankText(row);
    const key = merchantKey(text);
    if (!key || know.me.test(text) || know.partner.test(text)) continue;
    const back = toCents(row.amountHome!);
    const cost = costs
      // A payment app's name is on everyone's payments, so there only the same amount says it is the same purchase.
      .filter((c) => c.date <= row.date && days(c.date, row.date) <= 90 && sameMerchantKey(merchantKey(bankText(c)), key) && (isProcessor(key) ? left.get(c.id) === back : left.get(c.id)! >= back))
      .sort((a, b) => Number(left.get(b.id) === back) - Number(left.get(a.id) === back) || b.date.localeCompare(a.date))[0];
    if (!cost) continue;
    left.set(cost.id, left.get(cost.id)! - back);
    out.push({ row, cost });
  }
  return out;
}

const ROUND_TRIP_NOTE = "Your own money: into the joint account and back";

/**
 * Joint payments to you that only give back what you had just put in: nothing was bought. Not when both of you put in
 * that amount (how the account is filled), nor when you paid a purchase of that amount yourself: that is being paid back.
 */
function roundTrips(l: Loaded, know: Know, from: string): { row: Txn; sameDay: boolean }[] {
  const joint = l.rows.filter((t) => isJoint(t.account, know.accounts) && t.amountHome);
  const back = joint.filter((t) => t.date >= from && t.about === "settlement" && isExpense(t) && t.amountHome! < 0 && l.current("fact", t.id, "kind")?.by !== "you" && know.me.test(bankText(t)) && !know.partner.test(bankText(t)) && !entriesOn(l, t.id).length);
  if (!back.length) return [];
  const topUps = joint.filter((t) => t.amountHome! > 0 && isTransfer(t));
  const by = topUpsBy(topUps, l.people, ownOutflows(l));
  const same = (a: Txn, b: Txn) => a.account === b.account && Math.abs(toCents(a.amountHome!)) === Math.abs(toCents(b.amountHome!));
  const bothPutIn = (u: Txn) => topUps.some((o) => by.get(o.id) !== "me" && same(o, u) && days(o.date, u.date) <= 2);
  const fronted = (s: Txn) => l.rows.some((t) => t.account && !isJoint(t.account, know.accounts) && isExpense(t) && Math.abs(toCents(t.amountHome ?? 0) - toCents(s.amountHome!)) <= 5 && days(t.date, s.date) <= 7);
  const used = new Set<string>();
  return back.flatMap((row) => {
    const put = topUps
      .filter((u) => !used.has(u.id) && by.get(u.id) === "me" && same(u, row) && u.date <= row.date && days(u.date, row.date) <= WINDOW && !bothPutIn(u))
      .sort((a, b) => b.date.localeCompare(a.date))[0];
    if (!put || fronted(row)) return [];
    used.add(put.id);
    return [{ row, sameDay: put.date === row.date }];
  });
}

/** Joint payments to you with no other side after a week, and the very cost they pay back. */
function paidBackElsewhere(l: Loaded, know: Know, ctx: { from: string; today: string }, matched: (t: Txn) => boolean): { settlement: Txn; cost: Txn }[] {
  const used = new Set<string>();
  const out: { settlement: Txn; cost: Txn }[] = [];
  for (const s of l.rows) {
    if (s.date < ctx.from || days(s.date, ctx.today) <= 7 || s.about !== "settlement" || !isExpense(s) || !s.amountHome || matched(s)) continue;
    if (!know.me.test(bankText(s)) || know.partner.test(bankText(s)) || l.current("fact", s.id, "kind")?.by === "you") continue;
    const cost = l.rows
      .filter((t) => t.account && !isJoint(t.account, know.accounts) && isExpense(t) && t.share === 1 && Math.abs(toCents(t.amountHome ?? 0) - toCents(s.amountHome!)) <= 2 && days(t.date, s.date) <= 7)
      .filter((t) => !used.has(t.id) && l.current("fact", t.id, "share")?.by !== "you" && !entriesOn(l, t.id).length && !inSharedEvent(l, t.id))
      .sort((a, b) => days(a.date, s.date) - days(b.date, s.date))[0];
    if (!cost) continue;
    used.add(cost.id);
    out.push({ settlement: s, cost });
  }
  return out;
}

/**
 * What each account number means, from the transfers that had it before: the savings account you said it is, or null for an
 * account whose own lines tally reads (they paired) or that you said is just another account of yours.
 */
function accountsByNumber(l: Loaded, numberOf: Map<string, string>, pairedTo: Map<string, string>): Map<string, string | null> {
  const out = new Map<string, string | null>();
  const paired = new Set([...pairedTo].flat());
  for (const t of [...l.rows].sort((a, b) => a.date.localeCompare(b.date))) {
    const number = numberOf.get(t.id);
    if (!number || t.kind !== "Move" || t.to === PERSON) continue;
    const said = ["kind", "to", "review"].some((f) => l.current("fact", t.id, f)?.by === "you") && !t.needsReview;
    if (paired.has(t.id)) out.set(number, null);
    else if (said) out.set(number, t.to ?? null);
  }
  return out;
}

/**
 * The transfers step: pairs the two sides of a move between your accounts (rows from `from` on), files
 * savings with no other side, flags what has no match, and fixes joint paybacks. Each change is one decision.
 */
export function transfersStep(l: Loaded, ctx: StepContext & { from: string }) {
  const know = knowFrom(l.things);
  const pairedTo = new Map<string, string>();
  for (const t of l.rows) {
    const to = l.current("fact", t.id, "transfer")?.value;
    if (to) pairedTo.set(t.id, to);
  }
  const paired = new Set(pairedTo.values());
  /** Savings this step filed for want of another side (not you, not a rule). */
  const filed = (t: Txn) => isSaving(t) && l.current("fact", t.id, "to")?.by === "transfer";
  // One bank books its side days before the other: too early to say there is none. What you said it is, stays.
  const leave = (t: Txn) => t.date >= daysBefore(ctx.today, WINDOW) || ["kind", "to"].some((f) => l.current("fact", t.id, f)?.by === "you");
  const others = new Map(l.core.facts.flatMap((f) => (f.data.otherAccount ? [[f.id, String(f.data.otherAccount)] as const] : [])));
  const meant = accountsByNumber(l, others, pairedTo);
  /** What the bank said about the other side, before any rule guesses. */
  const known = (t: Txn): Pick<MatchCandidate, "leave" | "goesTo" | "newAccount"> => {
    const other = others.get(t.id);
    const mine = ["kind", "to"].some((f) => l.current("fact", t.id, f)?.by === "you");
    if (!other || mine) return { leave: leave(t) };
    // An account tally reads: its own line is still to come, or it moved there all the same.
    if (know.accounts.some((a) => a.name === other)) return { leave: true };
    if (!meant.has(other)) return { leave: leave(t), newAccount: true };
    const to = meant.get(other);
    return to ? { goesTo: to } : { leave: true };
  };
  const byId = new Map(l.rows.map((t) => [t.id, t]));
  const feeOf = new Map(l.core.facts.map((f) => [f.id, Number(f.data.fee ?? 0)]));
  const changes: Change[][] = [];
  const dec = (id: string, next: Record<string, unknown>, reason: string) => changes.push(setRow(l, byId.get(id)!, next, "transfer", { batch: ctx.id(), confidence: 1, reason }));
  const refunds = jointRefunds(l, know, ctx.from);
  for (const { row, cost } of refunds) dec(row.id, { kind: "Spend", to: null, category: cost.category, share: cost.share, review: null, notes: JOINT_REFUND_NOTE }, `Money back from ${cost.name}`);
  const refunded = new Set(refunds.map((r) => r.row.id));
  const asMove = { kind: "Move", to: null, category: know.tags?.answers?.move ?? null, notes: ROUND_TRIP_NOTE };
  const trips = roundTrips(l, know, ctx.from);
  // Back the same day is certain; some days later it is the likelier reading, so you are still asked.
  for (const { row, sameDay } of trips) dec(row.id, { ...asMove, review: sameDay ? null : true }, ROUND_TRIP_NOTE);
  const tripped = new Set(trips.map((t) => t.row.id));
  /** A joint payment to you that only moved money. */
  const moved = (t: Txn) => t.about === "settlement" && (tripped.has(t.id) || isTransfer(t));
  // Its other side was taken for a payback before that was known.
  for (const t of l.rows) {
    const other = t.date >= ctx.from && moved(t) ? byId.get(pairedTo.get(t.id) ?? "") : undefined;
    if (other && isPayback(other) && l.current("fact", other.id, "kind")?.by === "transfer") dec(other.id, { ...asMove, review: null }, ROUND_TRIP_NOTE);
  }
  const cands: MatchCandidate[] = l.rows
    .filter((t) => t.date >= ctx.from && !refunded.has(t.id) && ((t.kind === "Move" && (!t.to || filed(t))) || t.about === "settlement"))
    .map((t) => ({
      id: t.id,
      account: t.account,
      date: t.date,
      amountHome: t.amountHome,
      kind: tripped.has(t.id) ? "Move" : t.kind,
      to: filed(t) ? null : (t.to ?? null),
      filed: filed(t),
      ...known(t),
      name: t.bankName ?? t.name,
      ...(t.origAmount != null && t.origCurrency && t.origCurrency !== know.currency ? { orig: { amount: t.origAmount, currency: t.origCurrency, fee: feeOf.get(t.id) ?? 0 } } : {}),
      settlement: t.about === "settlement",
      moved: moved(t),
      said: l.current("fact", t.id, "kind")?.by === "you",
      linked: pairedTo.has(t.id) || paired.has(t.id),
      linkedTo: pairedTo.has(t.id) ? [pairedTo.get(t.id)!] : [],
      // What was answered once stays answered: a longer look back, as after a first import, doesn't ask it again.
      reviewed: t.needsReview || ["you", "model"].includes(l.current("fact", t.id, "review")?.by ?? ""),
    }));
  const plan = planMatch(cands, know);
  for (const [out, inn] of plan.pairs) {
    // The other side is here now: neither side is a question any more, and money that looked saved only moved.
    const o = { batch: ctx.id(), confidence: 1, reason: "Same amount into your other account" };
    const settled = (id: string) => {
      const t = byId.get(id)!;
      return t.about === "settlement" ? {} : { review: null, ...(filed(t) ? { to: null, ...(l.current("fact", id, "notes")?.by === "transfer" ? { notes: null } : {}) } : {}) };
    };
    changes.push([...setRow(l, byId.get(out)!, { transfer: inn, ...settled(out) }, "transfer", o), ...setRow(l, byId.get(inn)!, settled(inn), "transfer", o)]);
  }
  const byNumber = new Set(cands.filter((c) => c.goesTo).map((c) => c.id));
  for (const { id, to } of plan.savings)
    if (byNumber.has(id)) dec(id, { kind: "Move", to, review: null }, `The bank says it went to ${others.get(id)}, your ${to}`);
    else dec(id, { kind: "Move", to, review: null, notes: `To ${to} (no matching transfer found)` }, `To ${to}: no matching transfer found`);
  for (const id of plan.toFlag) changes.push(setRow(l, byId.get(id)!, { review: true }, "transfer"));
  for (const id of plan.paybacks) dec(id, { kind: "Spend", to: null, category: know.tags?.answers?.payback ?? null, notes: PAYBACK_NOTE }, PAYBACK_NOTE);
  // Paid back into an account you don't import: the cost you fronted is shared, and the joint side only moved money.
  const seen = new Set(plan.pairs.flat());
  for (const { settlement, cost } of paidBackElsewhere(l, know, ctx, (t) => tripped.has(t.id) || seen.has(t.id) || pairedTo.has(t.id) || paired.has(t.id))) {
    const o = { batch: ctx.id(), confidence: 1, reason: `Paid you back for ${cost.name}` };
    changes.push([...setRow(l, settlement, { kind: "Move", to: null, category: know.tags?.answers?.move ?? null, review: null }, "transfer", o), ...setRow(l, cost, { share: shareOf(settlement.account, know.accounts) }, "transfer", o)]);
  }
  return { summary: plan.summary, changes };
}
