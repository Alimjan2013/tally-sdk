/**
 * Shared events in the owner's ledger (an engine step, run before settle-up).
 *
 * The group tables (core/db/groups.ts) say who paid what and who shares it. The owner's money still comes
 * only from bank rows, so this step does three things:
 *
 * 1. Links claims to bank rows: a cost the owner wrote down as paid by them, or money between the owner and a
 *    friend, waits until one bank row matches it exactly (a friend's "you paid this" waits for the owner to pick it) (same cents, close in time;
 *    a row tagged with the event, or naming the friend, wins a tie). Money in that is exactly what a friend
 *    owes in the event's plan, from a bank text naming that friend, becomes their payment.
 * 2. Puts the owner's part on those rows: the owner's share of the event (their part of every cost, whoever
 *    paid it) goes on the bank rows they paid (`ownerRows`: the share drops). If they paid less than their
 *    share, the rest goes on their transfers out to friends (a Spend). Money friends send back is a Move with
 *    a person, and counts 0. The event is one counterparty: no per-person debt entries are written.
 * 3. Takes back what no longer holds: a row whose cost or payment was removed gets back what it had.
 *
 * Every judgment is by "group", with a `shared` judgment saying which event and which cost or payment the
 * row is. A field you changed by hand after that stays yours.
 */
import { costParts, ownerRows, type GroupCost } from "../group-split";
import type { Group, GroupCostRow, GroupMember, GroupPaymentRow } from "../db/groups";
import { addDays } from "../util";
import { judge, undoJudgment, type Loaded } from "../view";
import { setRow, swapEvent } from "../row-change";
import type { Change } from "../store";
import type { StepContext } from "./context";
import { bankText, isExpense, isWithPerson, type Txn } from "../report";
import { PERSON } from "../types";
import { personIn } from "../names";
import { isJoint } from "../accounts";
import { accountsFrom } from "../know";

export type GroupState = Pick<Group, "eventId" | "members" | "costs" | "payments">;

/** A cost or payment that a bank row now is (written back to the group tables). */
export interface GroupLink { eventId: string; part: "cost" | "payment"; id: string; factId: string; cents: number }
/** Money in that paid a friend's part, with no payment written down yet. */
export interface NewGroupPayment { eventId: string; from: string; to: string; cents: number; factId: string }

export interface GroupStepResult {
  linked: number;
  created: number;
  rows: number;
  released: number;
  /** Rows that already carry a per-row split with people: they can't also be in a shared event. */
  refused: string[];
}

/** The value of a row's `shared` judgment. */
export interface SharedRef { event: string; part: "cost" | "payment"; id: string }

const cents = (n: number) => Math.round(n * 100);
const LOOK_BACK = 150;

export function groupsStep(l: Loaded, groups: GroupState[], ctx: Pick<StepContext, "id" | "today">): { summary: GroupStepResult; links: GroupLink[]; created: NewGroupPayment[]; changes: Change[][] } {
  const out: GroupStepResult = { linked: 0, created: 0, rows: 0, released: 0, refused: [] };
  const links: GroupLink[] = [];
  const created: NewGroupPayment[] = [];
  const changes: Change[][] = [];
  const accounts = accountsFrom(l.things);
  const rowById = new Map(l.rows.map((t) => [t.id, t]));

  // Rows a person owes you something on (split, lent, repaid): the debts ledger has them, a shared event can't.
  const inDebts = new Set(l.debts.map((d) => d.txnId).filter(Boolean) as string[]);
  const used = new Set<string>();
  for (const g of groups) for (const x of [...g.costs, ...g.payments]) if (x.factId) used.add(x.factId);

  const since = addDays(ctx.today, -LOOK_BACK);
  const free = (t: Txn) => !used.has(t.id) && !inDebts.has(t.id) && !t.matched && !isJoint(t.account, accounts) && t.amountHome != null && t.date >= since;
  const inEvent = (t: Txn, eventId: string) => (l.current("fact", t.id, "events")?.value ?? []).includes(eventId);
  /** The one row that fits: alone, or the only one that `prefer` picks among several. */
  const one = (cands: Txn[], prefer: (t: Txn) => boolean) => (cands.length === 1 ? cands[0] : cands.filter(prefer).length === 1 ? cands.filter(prefer)[0] : null);
  const link = (g: GroupState, part: "cost" | "payment", x: { id: string }, t: Txn) => {
    used.add(t.id);
    links.push({ eventId: g.eventId, part, id: x.id, factId: t.id, cents: Math.abs(cents(t.amountHome!)) });
    out.linked++;
  };

  // 1. Claims onto bank rows, and money in that pays a friend's part.
  for (const g of groups) {
    const owner = g.members.find((m) => m.isOwner);
    if (!owner) continue;
    const memberById = new Map(g.members.map((m) => [m.id, m]));
    // Only a cost the owner wrote down is linked by itself. A friend saying "you paid this" waits for the owner to
    // pick the row: it would lower what the owner's bank row counts for them.
    for (const c of g.costs.filter((c) => c.paidBy === owner.id && !c.factId && (c.addedBy == null || c.addedBy === owner.id))) {
      const cands = l.rows.filter((t) => free(t) && t.amountHome! < 0 && cents(-t.amountHome!) === c.cents && t.date >= addDays(c.date, -3) && t.date <= addDays(c.date, 7) && (isExpense(t) || t.kind == null || t.needsReview));
      const t = one(cands, (r) => inEvent(r, g.eventId));
      if (t) link(g, "cost", c, t);
    }
    for (const p of g.payments.filter((p) => !p.factId && (p.from === owner.id || p.to === owner.id))) {
      const friend = memberById.get(p.from === owner.id ? p.to : p.from);
      const sign = p.to === owner.id ? 1 : -1;
      const day = p.at.slice(0, 10);
      const cands = l.rows.filter((t) => free(t) && Math.sign(t.amountHome!) === sign && Math.abs(cents(t.amountHome!)) === p.cents && t.date >= addDays(day, -7) && t.date <= addDays(day, 14));
      const t = one(cands, (r) => named(l, r, friend));
      if (t) link(g, "payment", p, t);
    }
  }
  // Money in, nobody wrote it down: exactly one friend's open part in one event, and the bank names them.
  const owed = groups.flatMap((g) => {
    const owner = g.members.find((m) => m.isOwner);
    if (!owner) return [];
    // Claims linked just now count: their bank rows are in.
    const now = (part: "cost" | "payment", x: { id: string; factId: string | null }) => x.factId ?? links.find((k) => k.eventId === g.eventId && k.part === part && k.id === x.id)?.factId ?? null;
    const nets = netsFor({ ...g, costs: g.costs.map((c) => ({ ...c, factId: now("cost", c) })), payments: g.payments.map((p) => ({ ...p, factId: now("payment", p) })) }, owner.id);
    return g.members.filter((m) => !m.isOwner && m.personId && (nets.get(m.id) ?? 0) < 0).map((m) => ({ g, owner, m, cents: -nets.get(m.id)! }));
  });
  if (owed.length) {
    for (const t of l.rows.filter((t) => free(t) && t.amountHome! > 0 && (t.kind == null || t.needsReview || isWithPerson(t)))) {
      const hits = owed.filter((o) => o.cents === cents(t.amountHome!) && named(l, t, o.m));
      if (hits.length !== 1) continue;
      const { g, owner, m } = hits[0];
      used.add(t.id);
      created.push({ eventId: g.eventId, from: m.id, to: owner.id, cents: hits[0].cents, factId: t.id });
      out.created++;
      hits[0].cents = -1;
    }
  }

  // 2. What each linked row should say.
  const want = new Map<string, { ref: SharedRef; next: Record<string, unknown> }>();
  for (const g of groups) {
    const owner = g.members.find((m) => m.isOwner);
    if (!owner) continue;
    const factOf = (part: "cost" | "payment", x: { id: string; factId: string | null }) => x.factId ?? links.find((k) => k.part === part && k.id === x.id && k.eventId === g.eventId)?.factId ?? null;
    const costs = g.costs.map((c) => ({ ...c, factId: factOf("cost", c) }));
    const pays = [
      ...g.payments.map((p) => ({ ...p, factId: factOf("payment", p) })),
      ...created.filter((n) => n.eventId === g.eventId).map((n, i) => ({ id: `new-${i}`, from: n.from, to: n.to, cents: n.cents, factId: n.factId, at: "" }) as unknown as GroupPaymentRow),
    ];
    // A row with a per-row split stays out (its people are in the debts ledger already).
    const refuse = (f: string | null) => {
      if (f && inDebts.has(f)) {
        out.refused.push(f);
        return true;
      }
      return !f || !rowById.has(f);
    };
    const counted = costs.filter((c) => c.paidBy !== owner.id || (c.factId && !refuse(c.factId)));
    const share = counted.reduce((s, c) => s + (costParts(c as GroupCost)[owner.id] ?? 0), 0);
    const paid = costs.filter((c) => c.paidBy === owner.id && c.factId && rowById.has(c.factId) && !inDebts.has(c.factId)).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
    const { rows, onSettleOut } = ownerRows(share, paid.map((c) => ({ id: c.factId!, cents: Math.abs(cents(rowById.get(c.factId!)!.amountHome!)) })));
    const mainCategory = paid.map((c) => rowById.get(c.factId!)!).sort((a, b) => a.amountHome! - b.amountHome!)[0]?.category ?? null;
    const events = (t: Txn) => swapEvent(l, l.current("fact", t.id, "events")?.value ?? [], (l.things.find((x) => x.id === g.eventId)?.data.kind as "trip" | "group") ?? "trip", g.eventId);
    for (const [i, c] of paid.entries()) {
      const t = rowById.get(c.factId!)!;
      const total = Math.abs(cents(t.amountHome!));
      want.set(t.id, { ref: { event: g.eventId, part: "cost", id: c.id }, next: { kind: "Spend", to: null, share: total ? rows[i].mineCents / total : 1, review: null, events: events(t) } });
    }
    // The owner's transfers out pay what is left of their share first (a cost); the rest is money lent.
    let left = onSettleOut;
    for (const p of pays.filter((p) => p.factId && rowById.has(p.factId) && !inDebts.has(p.factId)).sort((a, b) => rowById.get(a.factId!)!.date.localeCompare(rowById.get(b.factId!)!.date))) {
      const t = rowById.get(p.factId!)!;
      const ref: SharedRef = { event: g.eventId, part: "payment", id: p.id };
      if (p.from === owner.id && left > 0) {
        const total = Math.abs(cents(t.amountHome!));
        const mine = Math.min(left, total);
        left -= mine;
        want.set(t.id, { ref, next: { kind: "Spend", to: null, category: t.category ?? mainCategory, share: mine / total, review: (t.category ?? mainCategory) ? null : true, events: events(t) } });
      } else if (p.from === owner.id || p.to === owner.id) {
        want.set(t.id, { ref, next: { kind: "Move", to: PERSON, category: null, share: 1, review: null, events: events(t) } });
      }
    }
  }

  for (const [id, w] of want) {
    const t = rowById.get(id)!;
    const cur = l.current("fact", id, "shared");
    // Compared field by field: Postgres jsonb keeps keys in its own order.
    const same = cur?.by === "group" && cur.value?.event === w.ref.event && cur.value?.part === w.ref.part && cur.value?.id === w.ref.id;
    // A field you changed by hand after the row joined the event stays as you set it.
    const next = Object.fromEntries(Object.entries(w.next).filter(([f]) => {
      const j = l.current("fact", id, f);
      return !(same && j?.by === "you" && j.created > cur!.created);
    }));
    const batch = ctx.id();
    const rowChanges = setRow(l, t, next, "group", { batch, reason: "Shared event" });
    if (!same) rowChanges.push(judge({ subject: "fact", id, field: "shared", value: w.ref, by: "group", batch }));
    if (rowChanges.length) {
      changes.push(rowChanges);
      out.rows++;
    }
  }

  // 3. Rows that were in an event and no longer are: take back what this step said about them.
  const live = new Set(want.keys());
  for (const j of l.core.judgments) {
    if (j.subjectType !== "fact" || j.field !== "shared" || j.by !== "group" || j.undone || live.has(j.subjectId)) continue;
    if (l.current("fact", j.subjectId, "shared")?.id !== j.id) continue;
    const mine = l.core.judgments.filter((x) => x.subjectType === "fact" && x.subjectId === j.subjectId && x.by === "group" && !x.undone);
    changes.push(mine.map((x) => undoJudgment(x.id)));
    out.released++;
  }
  return { summary: out, links, created, changes };
}

/** Does the bank text name the person this member is? */
function named(l: Loaded, t: Txn, m: GroupMember | undefined): boolean {
  const p = m?.personId ? l.people.find((x) => x.id === m.personId) : undefined;
  return !!p && personIn(bankText(t), p);
}

/** Each member's net in the event as the owner's bank sees it (claims the bank hasn't shown yet don't count). */
function netsFor(g: GroupState, owner: string): Map<string, number> {
  const net = new Map<string, number>(g.members.map((m) => [m.id, 0]));
  const add = (id: string, c: number) => net.set(id, (net.get(id) ?? 0) + c);
  for (const c of g.costs as GroupCostRow[]) {
    if (c.paidBy === owner && !c.factId) continue;
    add(c.paidBy, c.cents);
    for (const [m, part] of Object.entries(costParts(c))) add(m, -part);
  }
  for (const p of g.payments) {
    if ((p.from === owner || p.to === owner) && !p.factId) continue;
    add(p.from, p.cents);
    add(p.to, -p.cents);
  }
  return net;
}
