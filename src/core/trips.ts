/**
 * Trips are tags. A row is in a trip when it carries its tag, whatever
 * its date: flights bought three months ahead belong by their tag. A trip's dates only suggest
 * untagged rows from those days. Categories stay what was bought (a dinner on a trip is Dining),
 * so "what did eating cost this year" includes the trip's dinners; the trip is the filtered view.
 *
 * What people owe you is not here: see debts.ts. A trip only shows who you split its rows with.
 */
import { r2 } from "./util";
import { defineEntity, f } from "./entity";
import type { Ledger } from "./view";
import { setRow, swapEvent } from "./row-change";
import { isExpense, isPayback, myAmount, type Txn } from "./report";
import { partsFor, type Debt } from "./debts";
import type { Person } from "./people";
import { isJoint } from "./accounts";
import { accountsFrom } from "./know";

export interface Trip {
  id: string;
  name: string;
  /** YYYY-MM-DD, or null. */
  start: string | null;
  end: string | null;
  notes: string;
}

export interface TripSummary extends Trip {
  /** Everything the trip's costs paid, before anyone's share. Positive. */
  total: number;
  /** Your part of those costs (each row's share). Positive. */
  myShare: number;
  /** Your part minus refunds tagged to the trip: what the trip costs you. Positive. */
  netCost: number;
  /** Your part by category (what was bought), largest first. */
  byCategory: { category: string; amount: number }[];
  /** Who you split the trip's rows with, and their part. What they still owe is on their balance. */
  parts: { personId: string; name: string; amount: number }[];
  rows: Pick<Txn, "id" | "date" | "name" | "account" | "amountHome" | "kind" | "category" | "share">[];
  /** Untagged costs dated inside the trip's dates: likely part of it. */
  suggested: Pick<Txn, "id" | "date" | "name" | "amountHome" | "category">[];
}


export function summarizeTrip(trip: Trip, rows: Txn[], debts: Debt[], people: Pick<Person, "id" | "name">[], suggested: Txn[] = []): TripSummary {
  let total = 0;
  let mine = 0;
  let back = 0;
  const by = new Map<string, number>();
  for (const t of rows) {
    if (isExpense(t) && t.amountHome != null) {
      total -= t.amountHome;
      mine -= myAmount(t);
      const c = t.category ?? "No category";
      by.set(c, (by.get(c) ?? 0) - myAmount(t));
    } else if (isPayback(t)) {
      back += myAmount(t);
      const c = t.category ?? "No category";
      by.set(c, (by.get(c) ?? 0) - myAmount(t));
    }
  }
  return {
    ...trip,
    total: r2(total),
    myShare: r2(mine),
    netCost: r2(mine - back),
    byCategory: [...by].map(([category, amount]) => ({ category, amount: r2(amount) })).filter((c) => c.amount).sort((a, b) => b.amount - a.amount),
    parts: partsFor(new Set(rows.map((r) => r.id)), debts, people),
    rows: rows
      .map(({ id, date, name, account, amountHome, kind, category, share }) => ({ id, date, name, account, amountHome, kind, category, share }))
      .sort((a, b) => a.date.localeCompare(b.date)),
    suggested: suggested.map(({ id, date, name, amountHome, category }) => ({ id, date, name, amountHome, category })),
  };
}

// ---------- on the core model: a trip is an event thing; a row carries it in its "events" judgment ----------

const toTrip = (t: { id: string; name: string; data: Record<string, any> }): Trip => ({ id: t.id, name: t.name, start: t.data.start ?? null, end: t.data.end ?? null, notes: t.data.notes ?? "" });

/** Every trip with what it cost you, newest first. */
export async function listTrips(io: Ledger, debts?: Debt[], people?: Person[]): Promise<TripSummary[]> {
  const l = await io.load();
  const things = l.things.filter((t) => t.type === "event" && t.data.kind === "trip");
  const order = (t: (typeof things)[number]) => t.data.start ?? "";
  const trips = things.sort((a, b) => order(b).localeCompare(order(a))).map(toTrip);
  const ds = debts ?? l.debts;
  const ps = people ?? l.people;
  const ranged = trips.filter((t) => t.start && t.end);
  const accounts = accountsFrom(l.things);
  const loose = l.rows.filter((t) => !t.trip && t.kind === "Spend" && (t.amountHome ?? 0) < 0 && !isJoint(t.account, accounts) && ranged.some((p) => t.date >= p.start! && t.date <= p.end!));
  return trips.map((trip) => {
    const near = trip.start && trip.end ? loose.filter((t) => t.date >= trip.start! && t.date <= trip.end!).sort((a, b) => a.date.localeCompare(b.date)) : [];
    return summarizeTrip(trip, l.rows.filter((t) => t.trip === trip.id), ds, ps, near);
  });
}

export interface TripInput {
  name?: string;
  start?: string | null;
  end?: string | null;
  notes?: string;
}

const trip = defineEntity<Trip, TripInput>({
  entity: "trip",
  type: "event",
  kind: "trip",
  toRow: toTrip,
  fields: { name: f.name(100), start: f.day("start"), end: f.day("end"), notes: f.text("notes") },
  after: (o) => (o.start && o.end && o.end < o.start ? "end must be on or after start" : undefined),
});
export const validateTrip = trip.validate;
export const createTrip = trip.create;
export const updateTrip = trip.update;

/** Deletes the trip; its rows just lose the tag (nothing else about them changes). */
export async function deleteTrip(io: Ledger, id: string) {
  const l = await io.load();
  if (!l.things.some((t) => t.id === id && t.type === "event")) throw new Error("No such trip.");
  const rows = l.rows.filter((t) => t.trip === id);
  await io.write([...rows.flatMap((t) => setRow(l, t, { events: swapEvent(l, l.current("fact", t.id, "events")?.value ?? [], "trip", null) }, "you")), { op: "removeThing", id }]);
  return { rows: rows.length };
}

/** Tag rows with a trip (or take the tag off, with tripId null). Returns each row's old tag, for undo. */
export async function tagRows(io: Ledger, tripId: string | null, ids: string[]) {
  const l = await io.load();
  if (tripId && !l.things.some((t) => t.id === tripId && t.type === "event" && t.data.kind === "trip")) throw new Error("No such trip.");
  const rows = l.rows.filter((t) => ids.includes(t.id));
  if (rows.length < new Set(ids).size) throw new Error("No such row.");
  await io.write(rows.flatMap((t) => {
    const events = swapEvent(l, l.current("fact", t.id, "events")?.value ?? [], "trip", tripId);
    return setRow(l, t, { events: events.length ? events : null }, "you");
  }));
  return { before: rows.map((t) => ({ id: t.id, trip: t.trip ?? null })) };
}
