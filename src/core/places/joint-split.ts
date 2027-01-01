/**
 * Who keeps the joint account going: what each of you put in for the two of you, and what it paid for. Read from the same
 * counted rows as every total, so money sent there by mistake, or taken out again, is in neither. Every line of the
 * account is in just one of the numbers: you + partner + unknown + other − spent is what its balance changed by.
 */
import { isJoint } from "../accounts";
import { ownShare, ownOutflows, topUpsOf, whoPutIn, type TopUpCard } from "../joint";
import { accountsFrom } from "../know";
import { namedOn } from "../names";
import { bankText, isMove, type Txn } from "../report";
import { todayOf } from "../time-zone";
import { addMonth, fromCents, toCents } from "../util";
import type { Loaded } from "../view";
import { countedRows } from "./counted";
import { readAll } from "./read";

interface Sums {
  /** What you put in for the two of you: less what you took out again, and what the account paid for you alone. */
  you: number;
  partner: number;
  /** Put in, and tally can't tell by whom (`cards`, `unknownRows`). */
  unknown: number;
  /** In from anyone else, such as interest or a friend, less what was moved on to another account. */
  other: number;
  /** What it paid for the two of you, less refunds: half of it is yours. */
  spent: number;
}
export interface JointMonth extends Sums {
  month: string;
}
export interface JointSplit extends Sums {
  months: JointMonth[];
  /** Cards that put money in, when it isn't known whose they are, or your accounts say otherwise than you did. */
  cards: TopUpCard[];
  /** The top-ups in `unknown`, the newest first. */
  unknownRows: { id: string; date: string; name: string; amountHome: number }[];
}

const KEYS = ["you", "partner", "unknown", "other", "spent"] as const;
const none = (): Sums => ({ you: 0, partner: 0, unknown: 0, other: 0, spent: 0 });
const inEuros = (s: Sums) => Object.fromEntries(KEYS.map((k) => [k, fromCents(s[k])])) as unknown as Sums;

/** The last `months` months, this one included, the newest first. */
export function jointSplit(l: Loaded, months = 12): JointSplit {
  const accounts = accountsFrom(l.things);
  const from = `${addMonth(todayOf(l.things), 1 - months).slice(0, 7)}-01`;
  const raw = new Map(l.rows.map((t) => [t.id, t]));
  const { by, cards } = whoPutIn(topUpsOf(l.rows, accounts), l.people, ownOutflows(l));
  const { paidYouBack, forPartner } = readAll(l);
  const owners = l.people.filter((p) => p.relation === "me" || p.relation === "partner");
  const named = (t: Txn) => {
    const [who, more] = namedOn(bankText(t), "", owners);
    return who && !more ? (who.relation === "me" ? "you" : "partner") : null;
  };
  // What the other owner put in for a cost of only yours: it is booked as a debt on that top-up.
  const forYou = new Set(l.debts.filter((d) => d.kind === "repaid" && by.get(d.txnId ?? "") === "partner").map((d) => d.txnId));
  const friends = new Set(l.debts.filter((d) => !owners.some((p) => p.id === d.personId)).map((d) => d.txnId));

  /** Which number a line is in. */
  const part = (t: Txn): (typeof KEYS)[number] => {
    const was = raw.get(t.id)!;
    if (by.has(t.id)) {
      if (friends.has(t.id)) return "other";
      if (forYou.has(t.id)) return "you";
      if (forPartner.has(t.id)) return "partner";
      const who = by.get(t.id);
      return who === "me" ? "you" : (who ?? "unknown");
    }
    if (t.kind === "Spend" || paidYouBack.has(t.id)) {
      const share = was.about === "settlement" ? null : ownShare(l, was);
      return share === 1 ? "you" : share === 0 ? "partner" : "spent";
    }
    return (isMove(t) && t.amountHome! < 0 && named(t)) || "other";
  };

  const sums = new Map<string, Sums>();
  const all = none();
  const unknownRows: JointSplit["unknownRows"] = [];
  for (const t of countedRows(l)) {
    if (!isJoint(t.account, accounts) || t.amountHome == null || t.date < from) continue;
    const month = t.date.slice(0, 7);
    const m = sums.get(month) ?? sums.set(month, none()).get(month)!;
    const k = part(t);
    const cents = toCents(t.amountHome) * (k === "spent" ? -1 : 1);
    m[k] += cents;
    all[k] += cents;
    if (k === "unknown") unknownRows.push({ id: t.id, date: t.date, name: t.name, amountHome: t.amountHome });
  }
  return {
    ...inEuros(all),
    months: [...sums].sort(([a], [b]) => b.localeCompare(a)).map(([month, s]) => ({ month, ...inEuros(s) })),
    cards,
    unknownRows: unknownRows.sort((a, b) => b.date.localeCompare(a.date)),
  };
}
