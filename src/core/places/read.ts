/**
 * From what tally has to lines with parts: what you, a rule or a receipt decided is translated as it stands. Money
 * with a person stays with them until something says what it was: your answer, a message sent with it, or that it
 * came back (came-back.ts). A model's guess about a person is no such thing.
 */
import { accountOf, isJoint, shareOf } from "../accounts";
import type { Debt } from "../debts";
import { knowFrom } from "../know";
import { namedOn } from "../names";
import { bankText, isExchange, isExpense, isMove, isPayback, isSaving, isTransfer, isWithPerson, type Txn } from "../report";
import { daysBetween, halfEven, toCents } from "../util";
import { bankNotesOf, type Loaded } from "../view";
import { cancelled } from "./came-back";
import { creditLines, unseen } from "./credit";
import { isPaybackByTransfer, roundsOf, type Round } from "./returned";
import { partsTotal, type Line, type Part } from "./places";

/** What you said about a line with a person (the judged field "place"). */
export type Said = { in: "outside"; category: string; income?: boolean; /** Only the part of a card's repayment tally can't see. */ unseen?: true } | { in: "mine" } | { in: "with"; personId?: string } | Even;
/**
 * You called it even with this person (even.ts). "mine": nobody has anything of this line any more. "with": it stays
 * theirs but for `left`. `left` (cents, with the line's sign) is what counts as spent or earned. `batch`: the whole of it.
 */
export type Even = { in: "mine" | "with"; even: true; personId: string; batch: string; left?: number; category?: string };
export const PLACE = "place";

/** What a person wrote with the money ("happy birthday"), or null for the words an app fills in by itself. */
export function messageOf(notes: string): string | null {
  const first = notes.split(" · ")[0]!.replace(/^转账备注[:：]/, "").trim();
  return !first || /^(微信转账|微信|支付宝|转账|收款|transfer|[\d.,¥€ ]+|银联.*|MobilePay.*|From .*)$/i.test(first) ? null : first;
}

/** A line's own words say what it was: a message, or a type or name that isn't money from one person to another. */
const explains = (t: Txn, notes: string, type: string) => !!messageOf(notes) || (!!type && !/转账|红包|代付$|transfer|^IN$|^OUT$/i.test(type)) || /亲友代付/.test(type) || /店/.test(bankText(t));

/** Someone the bank names whom you haven't told tally about: their name there, without what stands in brackets after it. */
export const unknownName = (text: string) => text.replace(/^\s*(?:transfer|payment)?\s*(?:to|from)\s+/i, "").replace(/[(（].*$/, "").replace(/\s+/g, " ").trim() || text;

/** The other owner puts money for a cost of only theirs into the joint account within so many days of it. */
const TOP_UP_DAYS = 5;
/** The joint account pays you back for a shared purchase within so many days. */
const PAID_BACK_DAYS = 3;
/** You type that transfer yourself: 20.20 for 20.21. */
const TYPED_CENTS = 5;
/** Someone you split a cost with whom tally has no name for. */
export const NOBODY = "?";

const part = (whole: number, share: number) => Math.sign(whole) * halfEven(Math.abs(whole) * share);

/** Your answer about a payment. What you filed it as since then (its kind) replaces it: the last thing you said counts. */
export function answerOn(l: Pick<Loaded, "current">, id: string): Said | null {
  const said = l.current("fact", id, PLACE);
  const kind = l.current("fact", id, "kind");
  return said?.value && !(kind?.by === "you" && kind.created > said.created) ? (said.value as Said) : null;
}

const read = new WeakMap<Loaded, { lines: Line[]; rounds: Round[] }>();

export const readLines = (l: Loaded): Line[] => readAll(l).lines;

/** The lines, and the cases of money that went and came back that they were read with. */
export function readAll(l: Loaded): { lines: Line[]; rounds: Round[] } {
  const known = read.get(l);
  if (known) return known;
  const now = readNow(l);
  read.set(l, now);
  return now;
}

function readNow(l: Loaded): { lines: Line[]; rounds: Round[] } {
  const know = knowFrom(l.things);
  const notesOf = bankNotesOf(l);
  const facts = new Map(l.core.facts.map((f) => [f.id, f]));
  const nameOf = new Map(l.people.map((p) => [p.id, p.name]));
  const debts = new Map<string, Debt[]>();
  for (const d of l.debts) if (d.txnId) debts.set(d.txnId, [...(debts.get(d.txnId) ?? []), d]);
  const me = l.people.filter((p) => p.relation === "me");
  const others = l.people.filter((p) => p.relation !== "me");
  const partner = others.find((p) => p.relation === "partner")?.name;

  const whoOf = (t: Txn) => {
    const booked = debts.get(t.id)?.[0];
    if (booked) return nameOf.get(booked.personId) ?? NOBODY;
    const name = unknownName(bankText(t));
    return others.find((p) => p.name === name || p.aliases.includes(name))?.name ?? namedIn(t) ?? name;
  };

  // Your own money put into the joint account for its other owner: they hold it, whichever account it is in.
  const forPartner = new Set(
    l.rows.filter((t) => t.account && !isJoint(t.account, know.accounts) && debts.get(t.id)?.some((d) => d.kind === "lent" && nameOf.get(d.personId) === partner)).map((t) => `${t.date} ${toCents(t.amountHome ?? 0)}`),
  );
  // The other owner paying a cost of only theirs back into it.
  const onlyTheirs = l.rows.filter((t) => t.account && t.share === 0 && isExpense(t) && isJoint(t.account, know.accounts));
  const paysTheirs = (t: Txn) => onlyTheirs.some((c) => c.amountHome === -t.amountHome! && Math.abs(daysBetween(c.date, t.date)) <= TOP_UP_DAYS);

  const toMe = (t: Txn) => namedOn(bankText(t), "", me).length > 0;
  // What you paid for the two of you from an account of your own and got back whole from the joint one.
  const paidWhole = (back: Txn) =>
    l.rows.find((c) => c.account && !isJoint(c.account, know.accounts) && isExpense(c) && c.share === 1 && Math.abs(toCents(c.amountHome!) - toCents(back.amountHome!)) <= TYPED_CENTS && Math.abs(daysBetween(c.date, back.date)) <= PAID_BACK_DAYS);

  // The other way round: the purchase is already down as shared, and the joint account's transfer as a move. The other
  // owner's part is back with you. Each transfer pays back one purchase.
  const toMeFromJoint = l.rows.filter((b) => b.account && isJoint(b.account, know.accounts) && isTransfer(b) && (b.amountHome ?? 0) < 0 && toMe(b));
  const usedUp = new Set<string>();
  const paidBack = (c: Txn) => {
    if (!c.account || !isExpense(c)) return false;
    const gap = (b: Txn) => Math.abs(toCents(b.amountHome!) - toCents(c.amountHome!));
    const back = toMeFromJoint.find((b) => !usedUp.has(b.id) && c.share === shareOf(b.account, know.accounts) && gap(b) <= TYPED_CENTS && Math.abs(daysBetween(c.date, b.date)) <= PAID_BACK_DAYS);
    if (back) usedUp.add(back.id);
    return !!back;
  };
  /** Whom the bank or its note names, when it is one person you told tally about. */
  const namedIn = (t: Txn) => {
    const named = namedOn(bankText(t), notesOf(t.id), others);
    return named.length === 1 ? named[0]!.name : undefined;
  };

  const rows = l.rows.filter((t) => (t.account ? accountOf(t.account, know.accounts) : t.kind) && t.amountHome != null);
  const hidden = unseen(creditLines(l, rows));
  /** What of a card's repayment tally can't see, in cents of this line. */
  const unseenIn = (t: Txn) => part(toCents(t.amountHome!), Math.min(1, (hidden.get(t.id)?.cents ?? 0) / Math.max(1, Math.abs(toCents(t.origAmount ?? t.amountHome!)))));

  const partsOf = (t: Txn, cents: number, joint: boolean): Part[] => {
    const whole = toCents(t.amountHome!);
    const v = answerOn(l, t.id);
    if (v) {
      if ("even" in v) {
        const left = v.left ?? 0;
        const rest: Part = { cents: cents - left, place: v.in === "mine" ? { in: "mine" } : { in: "with", who: nameOf.get(v.personId) ?? whoOf(t) }, why: "even" };
        return left ? [rest, { cents: left, place: { in: "outside", category: v.category ?? null, ...(left > 0 ? { income: true } : {}) }, why: "even" }] : [rest];
      }
      if (v.in === "outside" && v.unseen) {
        const extra = unseenIn(t);
        return [...(extra ? [{ cents: extra, place: { in: "outside" as const, category: v.category }, why: "unseen" as const }] : []), { cents: cents - extra, place: { in: "mine" }, why: "said" }];
      }
      return [{ cents, place: v.in === "with" ? { in: "with", who: (v.personId && nameOf.get(v.personId)) || whoOf(t) } : v, ...(v.in === "with" && v.personId ? {} : { why: "said" as const }) }];
    }
    const guessed = (t.about?.startsWith("person") || isWithPerson(t)) && l.current("fact", t.id, "kind")?.by === "model" && !debts.has(t.id) && l.current("fact", t.id, "share")?.by !== "you";
    if (guessed && !explains(t, notesOf(t.id), String(facts.get(t.id)?.data.bankType ?? "")))
      // Marked as a move between your own when it came back whole: nobody has it any more.
      return [isMove(t) && !isWithPerson(t) ? { cents, place: { in: "mine" }, why: "came-back" } : { cents, place: { in: "with", who: whoOf(t) } }];
    if (isWithPerson(t)) return [{ cents, place: { in: "with", who: whoOf(t) }, why: debts.has(t.id) ? "split" : undefined }];
    if (joint && partner && whole > 0 && (forPartner.has(`${t.date} ${-whole}`) || paysTheirs(t))) return [{ cents, place: { in: "with", who: partner }, why: "split" }];
    if (isTransfer(t) || isExchange(t) || isSaving(t) || t.kind === null) return [{ cents, place: { in: "mine" }, why: "said" }];
    // The joint account paid you back a purchase you had paid whole: its half goes off what you spent. When that money's own
    // line is here too, it already takes the whole purchase off; without such a purchase, this is your half of one tally can't see.
    const bought = joint && !t.matched && whole < 0 && isExpense(t) && toMe(t) && paidWhole(t);
    if (bought) return [{ cents: whole, place: { in: "mine" }, why: "said" }, { cents: cents - whole, place: { in: "outside", category: bought.category }, why: "came-back" }];
    return splitCost(t, whole, cents, joint);
  };

  /** Your part of a cost; the rest is with the people you split it with, or on a joint account with its other owner. */
  const splitCost = (t: Txn, whole: number, cents: number, joint: boolean): Part[] => {
    const mine = part(whole, t.share);
    const parts: Part[] = [{ cents: mine, place: { in: "outside", category: t.category, ...(isExpense(t) || isPayback(t) ? {} : { income: true }) }, why: "said" }];
    let rest = cents - mine;
    const all = debts.get(t.id) ?? [];
    const split = all.filter((d) => d.kind === "split" || d.kind === "lent");
    for (const d of split) {
      // What you let go of it is in your part already.
      const owed = toCents(d.amount) + all.reduce((s, x) => s + (x.kind === "forgiven" && x.personId === d.personId ? toCents(x.amount) : 0), 0);
      const theirs = Math.abs(rest) < Math.abs(owed) ? rest : -owed;
      if (!theirs) continue;
      parts.push({ cents: theirs, place: { in: "with", who: nameOf.get(d.personId) ?? NOBODY }, why: "split" });
      rest -= theirs;
    }
    // A split among several leaves a cent or so to nobody: it stays with you, as in splitParts.
    if (Math.abs(rest) <= split.length) parts[0]!.cents += rest;
    else if (!joint && paidBack(t)) parts.push({ cents: rest, place: { in: "mine" }, why: "came-back" });
    else parts.push({ cents: rest, place: { in: "with", who: (joint && partner) || namedIn(t) || NOBODY }, why: "split" });
    return parts;
  };

  const lines = rows.map((t): Line => {
    const joint = isJoint(t.account, know.accounts);
    const whole = toCents(t.amountHome!);
    const cents = joint ? part(whole, shareOf(t.account, know.accounts)) : whole;
    const parts = partsOf(t, cents, joint);
    if (partsTotal(parts) !== cents) throw new Error(`The parts of ${t.id} don't add up to it.`);
    const person = t.about?.startsWith("person") || isWithPerson(t);
    const answer = answerOn(l, t.id);
    const extra = answer || l.current("fact", t.id, "kind")?.by === "you" ? 0 : unseenIn(t);
    const evenWith = answer && "even" in answer && nameOf.get(answer.personId);
    return { id: t.id, date: t.date, cents, ...(answer ? { answered: true as const } : {}), ...(extra ? { unseen: { cents: extra, lender: hidden.get(t.id)!.lender } } : {}), ...(evenWith ? { who: evenWith } : person ? { who: whoOf(t) } : {}), paid: { cents: toCents(t.origAmount ?? t.amountHome!), currency: t.origCurrency ?? know.currency }, parts };
  });
  const rounds = roundsOf(l, whoOf);
  cameRound(l, lines, rounds);
  settle(lines);
  return { lines, rounds };
}

/** Puts money that went and came back where it was all along: yours after a mistake, with them while it was lent. */
function cameRound(l: Loaded, lines: Line[], rounds: Round[]) {
  const by = new Map(lines.map((x) => [x.id, x]));
  const set = (t: Txn | undefined, place: Part["place"], why: Part["why"], state: Line["returned"]) => {
    const x = t && by.get(t.id);
    if (x) Object.assign(x, { parts: [{ cents: x.cents, place, why }], returned: state });
  };
  for (const r of rounds) {
    if (!r.was && !r.held) continue;
    const state = r.was ? "settled" : "asked";
    if (r.joint) {
      if (r.was === "payback") continue;
      set(r.back, { in: "mine" }, "came-back", state);
      if (r.side && l.current("fact", r.side.id, "kind")?.by !== "you") set(r.side, { in: "mine" }, "came-back", state);
      continue;
    }
    const first = by.get(r.first.id);
    const back = by.get(r.back.id);
    if (!first || !back) continue;
    first.who ??= r.who;
    back.who ??= r.who;
    if (r.was === "payback") {
      // It takes off what the first one cost (or earned), in the month it came back.
      const was = first.parts.find((p) => p.place.in === "outside")?.place;
      if (was) set(r.back, was, "said", state);
    } else if (r.was === "mistake") {
      const kept = first.cents + back.cents;
      const rest = first.parts.find((p) => p.place.in === "outside")?.place ?? { in: "with" as const, who: r.who };
      set(r.back, { in: "mine" }, "came-back", state);
      // Only some of it came back: the rest is what it was filed as.
      set(r.first, { in: "mine" }, "came-back", state);
      if (kept && r.first.origCurrency === r.back.origCurrency && Math.abs(first.paid.cents) !== Math.abs(back.paid.cents)) first.parts = [{ cents: -back.cents, place: { in: "mine" }, why: "came-back" }, { cents: kept, place: rest, why: "said" }];
    } else {
      const why = r.was ? "said" : undefined;
      set(r.first, { in: "with", who: r.who }, why, state);
      set(r.back, { in: "with", who: r.who }, why, state);
    }
  }
  // You called the joint side a move: the side on your own account is one too.
  const moved = new Set(l.rows.filter((t) => t.about === "settlement" && isTransfer(t) && l.current("fact", t.id, "kind")?.by === "you").map((t) => l.current("fact", t.id, "transfer")?.value).filter(Boolean));
  for (const t of l.rows) if (moved.has(t.id) && isPaybackByTransfer(l, t)) set(t, { in: "mine" }, "came-back", "settled");
}

/** Marks what came back, person by person. */
function settle(lines: Line[]) {
  const by = new Map(lines.map((x) => [x.id, x]));
  for (const list of openBy(lines).values())
    for (const group of cancelled(list)) {
      const its = group.map((id) => by.get(id)!);
      for (const x of its) x.parts = [{ ...x.parts[0]!, why: "came-back" }];
      // The rate moved in between: nobody owes that difference, it stayed with you.
      const off = partsTotal(its);
      const last = its.at(-1)!;
      if (off) last.parts = [{ ...last.parts[0]!, cents: last.cents - off }, { cents: off, place: { in: "mine" }, why: "came-back" }];
    }
}

/** Lines that are all with one person and still open, by person. */
export function openBy(lines: Line[]): Map<string, Line[]> {
  const out = new Map<string, Line[]>();
  for (const x of lines) {
    const p = x.parts[0]!;
    if (x.parts.length !== 1 || p.place.in !== "with" || (p.why && p.why !== "said")) continue;
    out.set(p.place.who, [...(out.get(p.place.who) ?? []), x]);
  }
  return out;
}
