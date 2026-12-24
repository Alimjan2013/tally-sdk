/**
 * From what tally has to lines with parts: what you, a rule or a receipt decided is translated as it stands, and
 * money with a person that nobody explained stays with them (came-back.ts then finds what cancels out).
 */
import { accountOf, isJoint, shareOf } from "../accounts";
import { knowFrom } from "../know";
import { namedOn } from "../names";
import { bankText, isExchange, isExpense, isPayback, isSaving, isTransfer, isWithPerson, type Txn } from "../report";
import { daysBetween, halfEven, toCents } from "../util";
import type { Loaded } from "../view";
import { cancelled } from "./came-back";
import { partsTotal, type Line, type Part } from "./places";

/** What a person wrote with the money ("happy birthday"), or null for the words an app fills in by itself. */
export function messageOf(notes: string): string | null {
  const first = notes.split(" · ")[0]!.replace(/^转账备注[:：]/, "").trim();
  return !first || /^(微信转账|微信|支付宝|转账|收款|transfer|[\d.,¥€ ]+|银联.*|MobilePay.*|From .*)$/i.test(first) ? null : first;
}

/** Someone the bank names whom you haven't told tally about: their name there, without what stands in brackets after it. */
const unknownName = (text: string) => text.replace(/^\s*(?:transfer|payment)?\s*(?:to|from)\s+/i, "").replace(/[(（].*$/, "").trim() || text;

const TOP_UP_DAYS = 5;

export interface ReadOptions {
  /** Lines whose decision is not taken over: they are worked out again. */
  again?: (t: Txn) => boolean;
  /** Bank names you said are one person. */
  same?: (name: string) => string;
  /** What a line's own words say it was for (a message, a type), or null when they don't. */
  explain?: (t: Txn, message: string | null) => Part["place"] | null;
}

export function readLines(l: Loaded, o: ReadOptions = {}): Line[] {
  const know = knowFrom(l.things);
  const notes = new Map(l.core.facts.map((f) => [f.id, String(f.data.bankNotes ?? "")]));
  const nameOf = new Map(l.people.map((p) => [p.id, p.name]));
  const debts = new Map<string, typeof l.debts>();
  for (const d of l.debts) if (d.txnId) debts.set(d.txnId, [...(debts.get(d.txnId) ?? []), d]);
  const whoOf = (t: Txn) => {
    const booked = debts.get(t.id)?.[0];
    const named = namedOn(bankText(t), notes.get(t.id) ?? "", l.people.filter((p) => p.relation !== "me"));
    const name = booked ? nameOf.get(booked.personId)! : named.length === 1 ? named[0]!.name : unknownName(bankText(t));
    return o.same?.(name) ?? name;
  };

  const me = l.people.filter((p) => p.relation === "me");
  const partner = l.people.find((p) => p.relation === "partner")?.name;
  const part = (whole: number, share: number) => Math.sign(whole) * halfEven(Math.abs(whole) * share);

  // Your own money put into the joint account for its other owner: they hold it, whichever account it is in.
  const forPartner = new Set(partner ? l.rows.filter((t) => t.account && !isJoint(t.account, know.accounts) && debts.get(t.id)?.some((d) => d.kind === "lent" && nameOf.get(d.personId) === partner)).map((t) => `${t.date} ${toCents(t.amountHome ?? 0)}`) : []);

  // The other owner paying a cost of only theirs back into it.
  const theirs = l.rows.filter((t) => t.account && t.share === 0 && isExpense(t) && isJoint(t.account, know.accounts));
  const paysTheirs = (t: Txn) => theirs.some((c) => c.amountHome === -t.amountHome! && Math.abs(daysBetween(c.date, t.date)) <= TOP_UP_DAYS);

  const lines = l.rows.filter((t) => (t.account ? accountOf(t.account, know.accounts) : t.kind) && t.amountHome != null).map((t): Line => {
    const joint = isJoint(t.account, know.accounts);
    const whole = toCents(t.amountHome!);
    const cents = joint ? part(whole, shareOf(t.account, know.accounts)) : whole;
    const line = (parts: Part[]): Line => ({ id: t.id, date: t.date, cents, paid: { cents: toCents(t.origAmount ?? t.amountHome!), currency: t.origCurrency ?? know.currency }, parts });
    if (o.again?.(t)) {
      const said = o.explain?.(t, messageOf(notes.get(t.id) ?? ""));
      return line([said ? { cents, place: said, why: "message" } : { cents, place: { in: "with", who: whoOf(t) } }]);
    }
    if (isWithPerson(t)) return line([{ cents, place: { in: "with", who: whoOf(t) }, why: debts.has(t.id) ? "split" : undefined }]);
    if (joint && partner && whole > 0 && (forPartner.has(`${t.date} ${-whole}`) || paysTheirs(t))) return line([{ cents, place: { in: "with", who: partner }, why: "split" }]);
    if (isTransfer(t) || isExchange(t) || isSaving(t) || t.kind === null) return line([{ cents, place: { in: "mine" }, why: "said" }]);
    const outside = { in: "outside" as const, category: t.category, ...(isExpense(t) || isPayback(t) ? {} : { income: true }) };
    // From the joint account to you: all of it is yours now, and the other owner's half of it came from them.
    if (joint && partner && whole < 0 && namedOn(bankText(t), "", me).length)
      return line([{ cents: whole, place: { in: "mine" }, why: "said" }, { cents: cents - whole, place: { in: "with", who: partner } }]);
    // Your part of a cost; the rest is with the people you split it with, or on a joint account with its other owner.
    const mine = part(whole, t.share);
    const parts: Part[] = [{ cents: mine, place: outside, why: "said" }];
    let rest = cents - mine;
    for (const d of (debts.get(t.id) ?? []).filter((d) => d.kind === "split" || d.kind === "lent")) {
      const lent = Math.abs(rest) < toCents(d.amount) ? rest : -toCents(d.amount);
      if (!lent) continue;
      parts.push({ cents: lent, place: { in: "with", who: nameOf.get(d.personId)! }, why: "split" });
      rest -= lent;
    }
    if (rest) parts.push({ cents: rest, place: { in: "with", who: (joint && partner) || "?" }, why: "split" });
    if (partsTotal(parts) !== cents) throw new Error(`${t.id}: parts don't add up`);
    return line(parts);
  });

  const byPerson = new Map<string, Line[]>();
  for (const x of lines) if (x.parts.length === 1 && x.parts[0]!.place.in === "with") byPerson.set(x.parts[0]!.place.who, [...(byPerson.get(x.parts[0]!.place.who) ?? []), x]);
  const by = new Map(lines.map((x) => [x.id, x]));
  for (const list of byPerson.values())
    for (const group of cancelled(list)) {
      const its = group.map((id) => by.get(id)!);
      for (const x of its) x.parts[0]!.why = "came-back";
      // The rate moved in between: nobody owes that difference, it stayed with you.
      const off = its.reduce((s, x) => s + x.cents, 0);
      const last = its.at(-1)!;
      if (off) last.parts = [{ ...last.parts[0]!, cents: last.cents - off }, { cents: off, place: { in: "mine" }, why: "came-back" }];
    }
  return lines;
}
