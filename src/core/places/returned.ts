/**
 * Money that went somewhere and came back: into the joint account and out of it again, or to a person and back. Three
 * things look like that, and none of them is told apart by who it was:
 *
 *   mistake  sent to the wrong place, or a test: back at once, and nobody ever owed anyone
 *   loan     someone had it for a while: it is on their balance until it came back
 *   payback  a real cost, paid back: what it was filed as stands
 *
 * All of it back the same day is a mistake, unasked. Anything less certain is asked once, and counts as nothing until
 * then if it still waited for an answer; what was decided before keeps counting. What you said about a payment stands.
 */
import { accountsFrom, knowFrom } from "../know";
import { about, homeCurrency } from "../currency";
import { isJoint } from "../accounts";
import { entriesOn } from "../debts";
import { ownOutflows, whoPutIn } from "../joint";
import { namedOn } from "../names";
import { bankText, isExchange, isExpense, isPayback, isSaving, isTransfer, isWithPerson, paidToPerson, type Txn } from "../report";
import { inSharedEvent } from "../steps/groups";
import { daysBetween, fromCents, toCents } from "../util";
import type { Loaded } from "../view";

export const RETURNS = ["mistake", "loan", "payback"] as const;
export type Returned = (typeof RETURNS)[number];
/** The judged field, on the payment that came back. `first`: the one it gives back. */
export const RETURNED = "returned";
export interface ReturnedSaid {
  was: Returned;
  first: string;
}

interface Leg {
  id: string;
  date: string;
  /** With the sign of the account it is on. */
  amount: number;
}

/** Money that came back, and tally can't tell why. */
export interface ReturnQuestion {
  /** The payment that gave it back: what an answer is about. */
  id: string;
  who: string;
  /** Through the joint account: then it is a mistake or a payback. */
  joint?: true;
  first: Leg;
  back: Leg;
  /** The likeliest answer, from how long it was away. */
  likely: Returned;
}

/** One case of money there and back. */
export interface Round {
  first: Txn;
  back: Txn;
  /** Your own account's side of a joint payment back to you. */
  side?: Txn;
  who: string;
  joint: boolean;
  /** What it was, when that is certain or you said it. */
  was: Returned | null;
  /** Until you answer, it counts as nothing. */
  held: boolean;
}

/** All of it back within so many days may still have been a mistake. */
const SOON = 10;
/** Money lent longer ago is for you to say on the person's page. */
const LOAN_DAYS = 120;
/** A day or so later, a mistake is likelier than a loan. */
const MISTAKE_DAYS = 3;
/** Smaller amounts that come back later aren't worth a question. */
const ASK_FROM = 20;
const PERSON_TYPE = /transfer|^IN$|^OUT$|转账/i;

const cents = (t: Txn) => toCents(t.amountHome ?? 0);
const gapOf = (a: Txn, b: Txn) => Math.abs(daysBetween(a.date, b.date));

export function roundsOf(l: Loaded, whoOf: (t: Txn) => string): Round[] {
  const { accounts } = knowFrom(l.things);
  const free = (t: Txn) => !!t.account && !!t.amountHome && !entriesOn(l, t.id).length && !inSharedEvent(l, t.id);
  const answers = new Map<string, ReturnedSaid>();
  for (const t of l.rows) {
    const j = l.current("fact", t.id, RETURNED);
    if (j?.value) answers.set(t.id, j.value as ReturnedSaid);
  }
  /** You said what this payment is, other than by answering this. */
  const said = (t: Txn) => l.current("fact", t.id, "kind")?.by === "you" || !!l.current("fact", t.id, "place")?.value;
  /** What you said after answering this: the last thing said counts. */
  const saidSince = (t: Txn, back: Txn) => {
    const at = l.current("fact", back.id, RETURNED)?.created ?? "";
    const [kind, place] = [l.current("fact", t.id, "kind"), l.current("fact", t.id, "place")];
    return (kind?.by === "you" && kind.created > at) || (!!place?.value && place.created > at);
  };
  const ctx: Ctx = { l, accounts, free, said, answers, saidSince, least: toCents(about(ASK_FROM, homeCurrency(l.things))), whoOf };
  return [...jointRounds(ctx), ...personRounds(ctx)];
}

interface Ctx {
  l: Loaded;
  accounts: ReturnType<typeof accountsFrom>;
  free: (t: Txn) => boolean;
  said: (t: Txn) => boolean;
  answers: Map<string, ReturnedSaid>;
  saidSince: (t: Txn, back: Txn) => boolean;
  least: number;
  whoOf: (t: Txn) => string;
}

/** At least half of it came back the same day. */
const mostOf = (first: Txn, back: Txn) => first.date === back.date && Math.abs(cents(back)) * 2 >= Math.abs(cents(first)) && Math.abs(cents(back)) < Math.abs(cents(first));

function jointRounds({ l, accounts, free, said, answers, saidSince, least }: Ctx): Round[] {
  const joint = l.rows.filter((t) => isJoint(t.account, accounts) && free(t));
  const topUps = joint.filter((t) => cents(t) > 0 && isTransfer(t));
  const backs = joint.filter((t) => cents(t) < 0 && t.about === "settlement" && (isExpense(t) || answers.has(t.id)));
  if (!topUps.length || !backs.length) return [];
  const { by } = whoPutIn(topUps, l.people, ownOutflows(l));
  const byId = new Map(l.rows.map((t) => [t.id, t]));
  const sideOf = new Map<string, Txn>();
  for (const t of l.rows) {
    const to = l.current("fact", t.id, "transfer")?.value as string | undefined;
    const other = to && byId.get(to);
    if (other) sideOf.set(t.id, other);
  }
  const named = (t: Txn) => {
    const who = namedOn(bankText(t), "", l.people.filter((p) => p.relation === "me" || p.relation === "partner"));
    return who.length === 1 ? who[0]! : undefined;
  };
  // Both of you putting in the same is how the account is filled.
  const filling = (u: Txn) => topUps.some((o) => by.get(o.id) !== by.get(u.id) && o.account === u.account && cents(o) === cents(u) && gapOf(o, u) <= 2);
  /** A purchase of yours of just this much: that is being paid back. */
  const bought = (s: Txn) => l.rows.some((t) => t.account && !isJoint(t.account, accounts) && isExpense(t) && Math.abs(cents(t) - cents(s)) <= 5 && gapOf(t, s) <= 7);
  /** What is left of each top-up, in cents, once some of it came back. */
  const left = new Map<string, number>();
  const leftOf = (u: Txn) => left.get(u.id) ?? cents(u);
  // The same day, in part: most of it, or more of one that came back in part already.
  const inPart = (u: Txn, s: Txn) => mostOf(u, s) || (left.has(u.id) && u.date === s.date && -cents(s) <= leftOf(u));
  const round = (s: Txn): Round | null => {
    const who = named(s);
    if (!who) return null;
    const mine = who.relation === "me";
    const told = answers.get(s.id);
    if (told && !saidSince(s, s)) {
      const first = byId.get(told.first);
      return first ? { first, back: s, side: mine ? sideOf.get(s.id) : undefined, who: who.name, joint: true, was: told.was, held: false } : null;
    }
    if (said(s)) return null;
    const put = topUps
      .filter((u) => leftOf(u) > 0 && by.get(u.id) === who.relation && u.account === s.account && !filling(u) && (cents(u) === -cents(s) ? !left.has(u.id) && u.date <= s.date && gapOf(u, s) <= SOON : inPart(u, s)))
      .sort((a, b) => Number(cents(b) === -cents(s)) - Number(cents(a) === -cents(s)) || gapOf(a, s) - gapOf(b, s))[0];
    if (!put || (mine && bought(s))) return null;
    const certain = put.date === s.date && cents(put) === -cents(s);
    if (!certain && -cents(s) < least && !left.has(put.id)) return null;
    return { first: put, back: s, side: mine ? sideOf.get(s.id) : undefined, who: who.name, joint: true, was: certain ? "mistake" : null, held: !certain && s.needsReview };
  };
  // What you answered first, then the largest, so a part finds the whole it is of.
  return [...backs]
    .sort((a, b) => Number(answers.has(b.id)) - Number(answers.has(a.id)) || a.date.localeCompare(b.date) || cents(a) - cents(b) || a.id.localeCompare(b.id))
    .flatMap((s) => {
      const r = round(s);
      if (!r) return [];
      left.set(r.first.id, leftOf(r.first) + cents(s));
      return [r];
    });
}

function personRounds({ l, accounts, free, said, answers, saidSince, least, whoOf }: Ctx): Round[] {
  const types = new Map(l.core.facts.map((f) => [f.id, String(f.data.bankType ?? "")]));
  const me = l.people.filter((p) => p.relation === "me");
  const others = l.people.filter((p) => p.relation !== "me");
  const byId = new Map(l.rows.map((t) => [t.id, t]));
  const withPerson = (t: Txn) =>
    !isJoint(t.account, accounts) && free(t) && t.share === 1 && !isTransfer(t) && !isSaving(t) && !isExchange(t) && !namedOn(bankText(t), "", me).length &&
    (isWithPerson(t) || !!t.about?.startsWith("person") || paidToPerson(bankText(t)) || PERSON_TYPE.test(types.get(t.id) ?? "") || (t.kind !== null && namedOn(bankText(t), "", others).length === 1));
  const by = new Map<string, Txn[]>();
  for (const t of l.rows) {
    if (!withPerson(t)) continue;
    const key = `${whoOf(t).toLowerCase()} ${t.origCurrency ?? ""}`;
    by.set(key, [...(by.get(key) ?? []), t]);
  }
  const paid = (t: Txn) => toCents(t.origAmount ?? t.amountHome!);
  return [...by.values()].flatMap((list) => {
    if (!list.some((t) => cents(t) > 0) || !list.some((t) => cents(t) < 0)) return [];
    const out: Round[] = [];
    const used = new Set<string>();
    const add = (first: Txn, back: Txn, was: Returned | null, held: boolean) => {
      used.add(first.id).add(back.id);
      out.push({ first, back, who: whoOf(first), joint: false, was, held });
    };
    for (const back of list) {
      const told = answers.get(back.id);
      const first = told && byId.get(told.first);
      if (told && first && !saidSince(back, back) && !saidSince(first, back)) add(first, back, told.was, false);
    }
    const pairs = list
      .flatMap((first) => list.filter((back) => cents(first) * cents(back) < 0 && first.date <= back.date && !answers.has(back.id)).map((back) => ({ first, back, days: gapOf(first, back), whole: paid(first) === -paid(back) })))
      .filter((p) => (p.whole ? p.days <= LOAN_DAYS : mostOf(p.first, p.back)))
      .sort((a, b) => Number(b.whole) - Number(a.whole) || a.days - b.days || a.first.date.localeCompare(b.first.date) || a.first.id.localeCompare(b.first.id));
    for (const { first, back, days, whole } of pairs) {
      if (used.has(first.id) || used.has(back.id)) continue;
      // What you said about the money that came back says what it was.
      if (said(back)) continue;
      const open = !said(first);
      if (whole && !days && open) add(first, back, "mistake", false);
      else if (Math.abs(cents(back)) >= least && !(isWithPerson(first) && isWithPerson(back))) add(first, back, null, open && back.needsReview && days <= SOON);
    }
    return out;
  });
}

/** What to ask, the newest first. */
export const returnQuestions = (rounds: Round[]): ReturnQuestion[] =>
  rounds
    .filter((r) => !r.was)
    .map((r): ReturnQuestion => {
      const leg = (t: Txn): Leg => ({ id: t.id, date: t.date, amount: fromCents(cents(t)) });
      const soon = r.joint || gapOf(r.first, r.back) <= MISTAKE_DAYS;
      return { id: r.back.id, who: r.who, ...(r.joint ? { joint: true as const } : {}), first: leg(r.first), back: leg(r.back), likely: soon ? "mistake" : "loan" };
    })
    .sort((a, b) => b.back.date.localeCompare(a.back.date) || a.id.localeCompare(b.id));

/** Your side of a joint payment that only moved money: taken for a payback before that was known. */
export const isPaybackByTransfer = (l: Loaded, t: Txn) => isPayback(t) && l.current("fact", t.id, "kind")?.by === "transfer";
