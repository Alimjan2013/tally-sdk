/**
 * Splitting a group's costs: everyone who took part adds what they paid, and the group settles once.
 * Pure functions in whole cents, no storage: the shared-event page and its owner use the same math.
 *
 * - A cost is paid by one person and shared by weights (1 = an equal part), by fixed amounts, or by
 *   items (each item shared equally by the people ticked on it). Spare rounding cents go one each, to
 *   whoever paid first.
 * - Each cost keeps its own list of people, so someone joining or leaving later never changes old costs.
 * - A balance is what someone paid minus their parts, plus what they have paid back since.
 * - The settle plan is a short way to make everyone even: the largest debt pays the largest credit first
 *   (greedy, so not always the true minimum). It is only a suggestion: it re-pairs people after any edit,
 *   so a person's debt to the owner is never written from it; the owner settles with the group as one.
 * - `ownerRows` puts the owner's part on the owner's own bank rows, so totals stay sums of bank rows.
 */
import { shareCents } from "./util";

/** How a cost is shared. Every map is keyed by member id. */
export type GroupSplit =
  | { by: "weights"; weights: Record<string, number> }
  | { by: "amounts"; amounts: Record<string, number> }
  | { by: "items"; items: { name: string; cents: number; members: string[] }[] };

export interface GroupCost {
  id: string;
  /** Whole cents, above 0. */
  cents: number;
  /** Member id of whoever paid. */
  paidBy: string;
  split: GroupSplit;
}

/** Money one member has given another to settle up. */
export interface GroupPayment {
  from: string;
  to: string;
  cents: number;
}

export interface MemberBalance {
  member: string;
  paid: number;
  share: number;
  /** > 0: the group owes them. < 0: they owe the group. In cents. */
  net: number;
}

export interface Transfer {
  from: string;
  to: string;
  cents: number;
}

const isCents = (n: number) => Number.isInteger(n);

/** `cents` shared by weight, payer first so a rounding tie gives the extra cent to whoever paid. */
function byWeight(cents: number, weights: Record<string, number>, paidBy: string): Record<string, number> {
  const ids = Object.keys(weights).filter((k) => weights[k] > 0);
  if (Object.values(weights).some((w) => !Number.isFinite(w) || w < 0)) throw new Error("Each weight must be a number, 0 or more.");
  if (!ids.length) throw new Error("At least one person must share the cost.");
  ids.sort((a, b) => (a === paidBy ? -1 : b === paidBy ? 1 : 0));
  const got = shareCents(cents, ids.map((k) => weights[k]));
  return Object.fromEntries(ids.map((k, i) => [k, got[i]]));
}

/** Each member's part of a cost, in cents. The parts always add up to the cost exactly. */
export function costParts(c: GroupCost): Record<string, number> {
  if (!isCents(c.cents) || c.cents <= 0) throw new Error("A cost is a whole number of cents above 0.");
  const s = c.split;
  if (s.by === "weights") return byWeight(c.cents, s.weights, c.paidBy);
  if (s.by === "amounts") {
    const vals = Object.values(s.amounts);
    if (vals.some((v) => !isCents(v) || v < 0)) throw new Error("Each amount is a whole number of cents, 0 or more.");
    if (vals.reduce((a, b) => a + b, 0) !== c.cents) throw new Error("The amounts must add up to the cost.");
    return Object.fromEntries(Object.entries(s.amounts).filter(([, v]) => v > 0));
  }
  if (s.items.reduce((a, it) => a + it.cents, 0) !== c.cents) throw new Error("The items must add up to the cost.");
  const out: Record<string, number> = {};
  for (const it of s.items) {
    if (!isCents(it.cents)) throw new Error("Each item is a whole number of cents.");
    if (!it.members.length) throw new Error(`Nobody shares "${it.name}" yet.`);
    if (it.cents === 0) continue;
    const parts = byWeight(it.cents, Object.fromEntries(it.members.map((m) => [m, 1])), c.paidBy);
    for (const [m, v] of Object.entries(parts)) out[m] = (out[m] ?? 0) + v;
  }
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== 0));
}

/** Every member's balance (members with nothing still listed, in the order given). */
export function groupBalances(members: string[], costs: GroupCost[], payments: GroupPayment[] = []): MemberBalance[] {
  const b = new Map(members.map((m) => [m, { member: m, paid: 0, share: 0, net: 0 }]));
  const at = (m: string) => b.get(m) ?? b.set(m, { member: m, paid: 0, share: 0, net: 0 }).get(m)!;
  for (const c of costs) {
    at(c.paidBy).paid += c.cents;
    for (const [m, v] of Object.entries(costParts(c))) at(m).share += v;
  }
  for (const x of b.values()) x.net = x.paid - x.share;
  for (const p of payments) {
    if (!isCents(p.cents) || p.cents <= 0) throw new Error("A payment is a whole number of cents above 0.");
    at(p.from).net += p.cents;
    at(p.to).net -= p.cents;
  }
  return [...b.values()];
}

/** A short way to make everyone even: the biggest debt pays the biggest credit first. */
export function settlePlan(balances: MemberBalance[]): Transfer[] {
  const owe = balances.filter((b) => b.net < 0).map((b) => ({ m: b.member, c: -b.net }));
  const get = balances.filter((b) => b.net > 0).map((b) => ({ m: b.member, c: b.net }));
  owe.sort((a, b) => b.c - a.c);
  get.sort((a, b) => b.c - a.c);
  const out: Transfer[] = [];
  for (let i = 0, j = 0; i < owe.length && j < get.length; ) {
    const c = Math.min(owe[i].c, get[j].c);
    out.push({ from: owe[i].m, to: get[j].m, cents: c });
    owe[i].c -= c;
    get[j].c -= c;
    if (owe[i].c === 0) i++;
    if (get[j].c === 0) j++;
  }
  return out;
}

/**
 * Where the owner's part of a group lands in their own books. `paidRows` are the owner's bank rows for
 * the group's costs (cents > 0). Their part goes on those rows first, in proportion to each row (a row's
 * "mine" never exceeds the row). Anything left over is `onSettleOut`: it belongs on the owner's own
 * transfer out to the group when they settle, and waits until that bank row exists.
 */
export function ownerRows(shareCents_: number, paidRows: { id: string; cents: number }[]): { rows: { id: string; mineCents: number }[]; onSettleOut: number } {
  if (!isCents(shareCents_) || shareCents_ < 0) throw new Error("A share is a whole number of cents, 0 or more.");
  const paid = paidRows.reduce((a, r) => a + r.cents, 0);
  if (!paid) return { rows: [], onSettleOut: shareCents_ };
  const onRows = Math.min(shareCents_, paid);
  const got = shareCents(onRows, paidRows.map((r) => r.cents));
  return { rows: paidRows.map((r, i) => ({ id: r.id, mineCents: got[i] })), onSettleOut: shareCents_ - onRows };
}
