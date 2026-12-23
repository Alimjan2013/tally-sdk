/**
 * The list reads the app makes on open (Inbox, balances, subscriptions, people, ...), saved on the read side
 * (core/db/read-model.ts readView). Each one needs the whole projected core to answer, but its answer only
 * changes when the core or the day does: so it is built once per core and day, and a read is one round trip.
 * `warm` builds them ahead (after the cron's import, and after a write from the app), so the next open is a
 * lookup even right after new rows came in.
 */
import { load } from "../core/db/core";
import { freshen, readView } from "../core/db/read-model";
import type { NeonStore } from "../core/db/neon-store";
import { loadSubscriptions } from "../core/db/reports";
import { balances } from "../core/debts";
import { priceChanged } from "../core/ops/decisions";

const builders = {
  /** GET /api/inbox without its alerts (alerts live in their own table and are read fresh). */
  async inbox(store: NeonStore) {
    const [suggestions, joint, waiting, recurring, auto, know] = await Promise.all([store.decisions.suggestions(), store.joint.questions(), store.receipts.waiting(), store.recurring.list(), store.decisions.recent(), store.know()]);
    return {
      suggestions,
      joint,
      documents: waiting.map(({ receipt: r, suggestions: s }) => ({
        receiptId: r.receiptId,
        date: r.date,
        store: r.store ?? null,
        total: r.total,
        currency: r.currency ?? know.currency,
        kind: r.docKind ?? null,
        note: r.note ?? null,
        dueDate: r.dueDate ?? null,
        items: r.items.length,
        candidates: s,
      })),
      recurring: recurring.filter((r) => r.status === "suggested" || priceChanged(r)).map((r) => ({ ...r, priceChanged: priceChanged(r) })),
      tracked: recurring.filter((r) => r.status === "active"),
      auto,
    };
  },
  subscriptions: (store: NeonStore, day: string) => loadSubscriptions(store, day),
  balances: async (store: NeonStore, day: string) => (await store.balances.summary(day)).summary,
  groups: async (store: NeonStore) => ({ groups: await store.groups.list() }),
  accounts: async (store: NeonStore) => ({ accounts: await store.accounts.list() }),
  rules: async (store: NeonStore) => ({ rules: await store.rules.list() }),
  "rule-items": async (store: NeonStore) => ({ rules: await store.rules.items() }),
  async settings(store: NeonStore) {
    const { currency, timeZone } = await store.know();
    return { currency, timeZone };
  },
  async trips(store: NeonStore) {
    const trips = await store.trips.list();
    return { trips: trips.map(({ id, name, start, end, notes }) => ({ id, name, start, end, notes })) };
  },
  async people(store: NeonStore) {
    const [people, debts] = await Promise.all([store.people.list(), store.debts.list()]);
    const [trips, joint, l] = await Promise.all([store.trips.list(debts, people), store.people.joint(), load(store.db)]);
    const named = new Set(debts.map((d) => d.txnId));
    const unassigned = l.rows
      .filter((t) => t.kind === "Move" && t.to === "person" && !named.has(t.id) && !l.current("fact", t.id, "shared")?.value)
      .slice(0, 50)
      .map(({ id, date, name, amountHome }) => ({ id, date, name, amountHome }));
    return { people, balances: balances(people, debts), unassigned, trips, joint };
  },
} satisfies Record<string, (store: NeonStore, day: string) => Promise<unknown>>;

export type ViewName = keyof typeof builders;
type ViewOf<N extends ViewName> = Awaited<ReturnType<(typeof builders)[N]>>;

/** One list, from the read side (built now if the core or the day moved since it was saved). */
export const view = <N extends ViewName>(store: NeonStore, name: N, at: string | Date = new Date()): Promise<ViewOf<N>> =>
  readView(store.db, name, at, (day) => builders[name](store, day) as Promise<ViewOf<N>>, (data) => complete(name, data));

/** Balances without exchange rates (the rates service was down) aren't kept: the next read tries again. */
const complete = (name: ViewName, data: unknown) => name !== "balances" || !!(data as { ratesDate?: string | null }).ratesDate;

/** Builds the read side ahead: the rows and every list, so the next reads are lookups. Errors are only logged. */
export async function warm(store: NeonStore, at: string | Date = new Date()): Promise<void> {
  await freshen(store.db, store).catch((e) => console.error("warm rows", e));
  for (const name of Object.keys(builders) as ViewName[]) await view(store, name, at).catch((e) => console.error("warm", name, e));
}

const warming = new Map<string, { again: boolean; p: Promise<void> }>();

/** `warm` after a write, at most one at a time per user: writes that come in a burst cause one more run, not one each. */
export function warmSoon(store: NeonStore): Promise<void> {
  const user = store.db.user ?? "";
  const cur = warming.get(user);
  if (cur) {
    cur.again = true;
    return cur.p;
  }
  const entry = { again: false, p: Promise.resolve() };
  entry.p = (async () => {
    do {
      entry.again = false;
      await warm(store);
    } while (entry.again);
  })().finally(() => warming.delete(user));
  warming.set(user, entry);
  return entry.p;
}
