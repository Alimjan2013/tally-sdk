/**
 * Whose cost was it, when the joint account paid? Half of it is yours, unless one of you put that same amount in
 * around then: then the joint account only fronted it, for one of you.
 *
 *   you put it in, for yourself        your cost, whole
 *   your partner put it in             their cost, none of it yours
 *   you put it in for your partner     none of it yours, and they owe you what you put in (and the other way round)
 *
 * Which of these it was can't be read off the bank, so it is asked, once, with the likeliest answer first. What
 * nobody put back is spent together, and that needs no question.
 */
import { about, homeCurrency } from "./currency";
import { accountsFrom } from "./know";
import { isJoint, shareOf } from "./accounts";
import { debtJudgment, entriesOn } from "./debts";
import { undoOf, without } from "./undo";
import { personIn } from "./names";
import type { Person } from "./people";
import { bankText, isExpense, isTransfer, type Txn } from "./report";
import { setRow } from "./row-change";
import { inSharedEvent } from "./steps/groups";
import type { Change } from "./store";
import { PERSON } from "./types";
import { addDays, r2, toCents as cents } from "./util";
import { judge, type Ledger, type Loaded } from "./view";

export const WHOSE = ["shared", "me", "partner"] as const;
export type Whose = (typeof WHOSE)[number];

/** A cost the joint account paid that one of you seems to have put back. */
export interface JointQuestion {
  /** The payment. */
  id: string;
  date: string;
  name: string;
  /** What it cost, in your home currency (positive). */
  amount: number;
  /** The likeliest answer: whoever put the money in. */
  by: "me" | "partner";
  topUp: { id: string; date: string; amount: number };
}

const dayGap = (a: string, b: string) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;

/** Money out of one of your own accounts, to match top-ups that carry no name. */
export type OwnOutflow = Pick<Txn, "id" | "date" | "amountHome">;

/** Your own money on its way to another of your accounts: where a top-up of the joint account can come from. */
export const ownOutflows = (l: Pick<Loaded, "rows" | "things">, from = ""): OwnOutflow[] => {
  const accounts = accountsFrom(l.things);
  return l.rows.filter((t) => t.account && !isJoint(t.account, accounts) && isTransfer(t) && (t.amountHome ?? 0) < 0 && t.date >= from);
};

/**
 * Who put money into the joint account, per top-up: from the bank text; one nobody is named for is yours when the
 * same amount left one of your own accounts within a day (each payment out counts once).
 */
export function topUpsBy(topUps: Txn[], people: Pick<Person, "relation" | "aliases">[], ownOut: OwnOutflow[]): Map<string, "me" | "partner" | null> {
  const unused = [...ownOut];
  const named = (t: Txn, relation: string) => people.some((p) => p.relation === relation && personIn(bankText(t), p));
  return new Map(
    topUps.map((t) => {
      if (named(t, "me")) return [t.id, "me"];
      if (named(t, "partner")) return [t.id, "partner"];
      const i = unused.findIndex((o) => o.amountHome != null && cents(-o.amountHome) === cents(t.amountHome!) && dayGap(o.date, t.date) <= 1);
      if (i < 0) return [t.id, null];
      unused.splice(i, 1);
      return [t.id, "me"];
    }),
  );
}

/** What you said a joint payment was, if you did. */
export const whoseOf = (l: Pick<Loaded, "current">, id: string): Whose | null => l.current("fact", id, "whose")?.value ?? null;

/**
 * Your share of a payment before any split with others: its account's. A joint one can also be all yours or all your
 * partner's, whether you answered that or set the share by hand, so it is read back from the row's share now.
 */
export function ownShare(l: Pick<Loaded, "core" | "current" | "things">, t: Pick<Txn, "id" | "account" | "amountHome" | "share">): number {
  const accounts = accountsFrom(l.things);
  const usual = shareOf(t.account, accounts);
  if (!isJoint(t.account, accounts)) return usual;
  const total = -(t.amountHome ?? 0);
  const ours = r2(total - entriesOn(l, t.id, ["split"]).reduce((s, j) => s + Number(j.value.amount), 0));
  if (!ours) return whoseOf(l, t.id) === "me" ? 1 : usual; // all of it is the others'
  const now = (t.share * total) / ours;
  return [usual, 1, 0].reduce((best, x) => (Math.abs(x - now) < Math.abs(best - now) ? x : best));
}

/** The top-up can come a few days before the payment, or some days after it. */
const BEFORE = 3;
const AFTER = 10;
/** Large amounts are put back rounded ("480" for 487.50); a small one has to be exact, or every top-up fits something. */
const fits = (cost: number, topUp: number, home: string) => cents(cost) === cents(topUp) || (cost >= about(200, home) && Math.abs(cost - topUp) <= cost * 0.02);

/** The joint payments of the last `days` days that one of you seems to have put back, newest first. */
export function jointQuestions(l: Loaded, today: string, days = 60): JointQuestion[] {
  const accounts = accountsFrom(l.things);
  const home = homeCurrency(l.things);
  const from = addDays(today, -days);
  const joint = l.rows.filter((t) => isJoint(t.account, accounts) && t.amountHome && t.date >= addDays(from, -BEFORE));
  const topUps = joint.filter((t) => t.amountHome! > 0 && isTransfer(t)).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const by = topUpsBy(topUps, l.people, ownOutflows(l, addDays(from, -BEFORE - 1)));
  // Both of you putting in the same is how the account is filled, not one of you paying something back.
  const alone = topUps.filter((t) => by.get(t.id) && !topUps.some((o) => by.get(o.id) !== by.get(t.id) && cents(o.amountHome!) === cents(t.amountHome!) && dayGap(o.date, t.date) <= 2));
  const asked = new Set(l.core.judgments.filter((j) => j.subjectType === "fact" && !j.undone && (j.field === "whose" || (j.field === "share" && j.by === "you"))).map((j) => j.subjectId));
  const costs = joint.filter((t) => t.date >= from && isExpense(t) && t.about !== "settlement" && !asked.has(t.id) && !entriesOn(l, t.id).length && !inSharedEvent(l, t.id));

  const pairs = costs.flatMap((t) =>
    alone
      .filter((u) => u.date >= addDays(t.date, -BEFORE) && u.date <= addDays(t.date, AFTER) && fits(-t.amountHome!, u.amountHome!, home))
      .map((u) => ({ t, u, off: Math.abs(-t.amountHome! - u.amountHome!), gap: dayGap(t.date, u.date) })),
  );
  pairs.sort((a, b) => a.off - b.off || a.gap - b.gap || a.t.id.localeCompare(b.t.id));
  const used = new Set<string>();
  const out: JointQuestion[] = [];
  for (const { t, u } of pairs) {
    if (used.has(t.id) || used.has(u.id)) continue;
    used.add(t.id).add(u.id);
    out.push({ id: t.id, date: t.date, name: t.name, amount: -t.amountHome!, by: by.get(u.id)!, topUp: { id: u.id, date: u.date, amount: u.amountHome! } });
  }
  return out.sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
}

export function jointOps(io: Ledger, today: () => Promise<string>) {
  return {
    questions: async (days?: number) => jointQuestions(await io.load(), await today(), days),
    /**
     * Whose cost a joint payment was. "shared": both of yours, as usual. When the other one of you had put the money
     * in, that is money lent: it goes on your partner's balance. One decision: `undo(batch)` takes it back.
     * Answering again takes the earlier answer back first, with the loan it made.
     */
    async answer(id: string, whose: Whose): Promise<{ batch: string }> {
      if (!WHOSE.includes(whose)) throw new Error("whose must be shared, me or partner.");
      const now = await io.load();
      const earlier = now.current("fact", id, "whose")?.batch;
      const l = earlier ? without(now, [earlier]) : now;
      const t = l.rows.find((r) => r.id === id);
      const accounts = accountsFrom(l.things);
      if (!t || !isJoint(t.account, accounts) || !isExpense(t) || !t.amountHome) throw new Error("That is not a payment from a joint account.");
      if (entriesOn(l, id).length || inSharedEvent(l, id)) throw new Error("This payment is split with others. Take the split off first.");
      const q = jointQuestions(l, await today(), 36_500).find((x) => x.id === id);
      const batch = crypto.randomUUID();
      const o = { batch, confidence: 1, reason: "You said whose cost it was" };
      const share = whose === "me" ? 1 : whose === "partner" ? 0 : shareOf(t.account, accounts);
      const changes: Change[] = [...(earlier ? undoOf(now, [earlier]) : []), judge({ id, field: "whose", value: whose, by: "you", ...o }), ...setRow(l, t, { share }, "you", o)];
      if (q && whose !== "shared" && whose !== q.by) {
        const partner = l.people.find((p) => p.relation === "partner" && !p.archived);
        if (!partner) throw new Error("Add your partner under people first, so what is owed has a name.");
        const topUp = l.rows.find((r) => r.id === q.topUp.id)!;
        // The row the money left or came in on: your own account's side when it is here.
        const paired = (r: { id: string }) => l.current("fact", r.id, "transfer")?.value === topUp.id;
        const outs = q.by === "me" ? ownOutflows(l).filter((r) => cents(-r.amountHome!) === cents(topUp.amountHome!) && dayGap(r.date, topUp.date) <= 4) : [];
        const mine = outs.find(paired) ?? outs.sort((a, b) => dayGap(a.date, topUp.date) - dayGap(b.date, topUp.date))[0];
        const row = q.by === "partner" ? topUp : l.rows.find((r) => r.id === mine?.id);
        const amount = r2(q.by === "me" ? topUp.amountHome! : -topUp.amountHome!);
        if (row && !entriesOn(l, row.id).length)
          changes.push(debtJudgment(partner.id, { kind: amount > 0 ? "lent" : "repaid", amount, txn: row.id }, "you", batch), ...setRow(l, row, { kind: "Move", to: PERSON, category: null, review: null }, "you", o));
        else changes.push(debtJudgment(partner.id, { kind: "manual", amount, note: t.name }, "you", batch));
      }
      await io.write(changes);
      return { batch };
    },
  };
}
