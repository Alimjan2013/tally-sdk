/**
 * What the app reads when it opens: the rows with their report, and the lists (Inbox, balances, subscriptions, ...).
 * Each needs the whole core, but its answer only changes when the core or the day does: it is worked out once and kept
 * in memory, beside the core itself. A ledger has one process, so nothing else has to know.
 */
import { balances } from "../core/debts";
import { priceChanged } from "../core/ops/decisions";
import type { Core } from "../core/project";
import { buildReport, type CategoryTags, type Report, type Txn } from "../core/report";
import { newNames } from "../core/subscriptions";
import { dayOf } from "../core/util";
import type { LedgerStore } from "../sqlite/ledger";

const kept = new WeakMap<Core, Map<string, Promise<unknown>>>();

/** `build`, once for this core. Requests that arrive together share it; one that failed or that `keep` finds incomplete is built again next time. */
async function once<T>(store: LedgerStore, what: string, build: () => Promise<T>, keep: (made: T) => boolean = () => true): Promise<T> {
  const core = await store.store.load();
  const of = kept.get(core) ?? kept.set(core, new Map()).get(core)!;
  const had = of.get(what) as Promise<T> | undefined;
  if (had) return had;
  const made = build();
  of.set(what, made);
  const forget = () => of.get(what) === made && of.delete(what);
  void made.then((r) => keep(r) || forget(), forget);
  return made;
}

// ---------- the rows and the report ----------

/** What the ledger screen needs besides the rows. */
export interface LedgerSummary {
  /** Built from every row (so paybacks find their group in any month). */
  report: Report;
  /** Category options: the ones you made and the ones rows use. */
  categories: string[];
  tags?: CategoryTags;
  /** Your home currency: what every amount here is in. */
  currency: string;
}

/** Rows, newest first, and what goes with them. */
export interface Ledger {
  rows: Txn[];
  summary: LedgerSummary;
}

const whole = (store: LedgerStore): Promise<Ledger> =>
  once(store, "rows", async () => {
    const [all, cats, know] = await Promise.all([store.rows.list(), store.categories.list(), store.know()]);
    const report = buildReport(all, know);
    return { rows: all.filter((r) => r.date), summary: { report, categories: [...new Set([...cats, ...report.categories])].sort(), tags: know.tags, currency: know.currency } };
  });

const pick = async (store: LedgerStore, pass: (r: Txn) => boolean): Promise<Ledger> => {
  const { rows, summary } = await whole(store);
  return { rows: rows.filter(pass), summary };
};

/** The rows dated from..to ("YYYY-MM-DD", both included), newest first, and the summary. */
export const readLedger = (store: LedgerStore, { from, to }: { from: string; to: string }) => pick(store, (r) => r.date >= from && r.date <= to);

/** One month's rows ("YYYY-MM") and the summary. */
export const readMonth = (store: LedgerStore, month: string) => pick(store, (r) => r.date.slice(0, 7) === month);

/** Which payments to look for. Everything given has to match. */
export interface RowFilter {
  /** "YYYY-MM-DD", both included. */
  from: string;
  to: string;
  /** In the name, the bank's text, the notes or the category; upper and lower case are the same. Several: any of them. */
  text?: string | string[];
  /** Without a sign, in your home currency or as the bank charged it, give or take `within`. */
  amount?: number;
  within?: number;
  account?: string;
  /** Its exact name; "" for the ones with none. */
  category?: string;
  /** The id of a trip or group. */
  event?: string;
  needsReview?: boolean;
}

/** The payments that match, newest first. */
export function findRows(store: LedgerStore, f: RowFilter): Promise<Ledger> {
  const texts = [f.text ?? []].flat().map((x) => x.toLowerCase());
  // Half a cent more, so a difference of exactly `within` counts whatever the floats say.
  const off = (f.within ?? 0) + 0.005;
  const near = (a: number | null | undefined) => a != null && Math.abs(Math.abs(a) - Math.abs(f.amount!)) <= off;
  return pick(
    store,
    (r) =>
      r.date >= f.from &&
      r.date <= f.to &&
      (!texts.length || texts.some((text) => [r.name, r.bankName, r.notes, r.category].some((x) => (x ?? "").toLowerCase().includes(text)))) &&
      (f.amount === undefined || near(r.amountHome) || near(r.origAmount)) &&
      (!f.account || r.account === f.account) &&
      (f.category === undefined || (r.category ?? "") === f.category) &&
      (!f.event || r.trip === f.event) &&
      (!f.needsReview || r.needsReview),
  );
}

/** The date of each account's last payment. */
export async function lastPayments(store: LedgerStore): Promise<Map<string, string>> {
  const last = new Map<string, string>();
  for (const r of (await whole(store)).rows) if (r.account && r.date > (last.get(r.account) ?? "")) last.set(r.account, r.date);
  return last;
}

// ---------- the lists ----------

const builders = {
  /** GET /api/inbox without its alerts (alerts live in their own table and are read fresh). */
  async inbox(store: LedgerStore) {
    const [suggestions, joint, waiting, recurring, auto, know] = await Promise.all([store.decisions.suggestions(), store.joint.questions(), store.receipts.waiting(), store.recurring.list(), store.decisions.recent(), store.know()]);
    // One the bank gave a new name is asked about once, under the new one.
    const renamed = newNames(recurring);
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
      recurring: recurring.filter((r) => !renamed.has(r.merchant)).filter((r) => r.status === "suggested" || priceChanged(r)).map((r) => ({ ...r, priceChanged: priceChanged(r) })),
      tracked: recurring.filter((r) => r.status === "active"),
      auto,
    };
  },
  subscriptions: (store: LedgerStore, day: string) => store.recurring.summary(day),
  balances: async (store: LedgerStore, day: string) => (await store.balances.summary(day)).summary,
  accounts: async (store: LedgerStore) => ({ accounts: await store.accounts.list() }),
  rules: async (store: LedgerStore) => ({ rules: await store.rules.list() }),
  "rule-items": async (store: LedgerStore) => ({ rules: await store.rules.items() }),
  async settings(store: LedgerStore) {
    const { currency, timeZone } = await store.know();
    return { currency, timeZone };
  },
  async trips(store: LedgerStore) {
    const trips = await store.trips.list();
    return { trips: trips.map(({ id, name, start, end, notes }) => ({ id, name, start, end, notes })) };
  },
  async people(store: LedgerStore) {
    const [people, debts] = await Promise.all([store.people.list(), store.debts.list()]);
    const [trips, joint] = await Promise.all([store.trips.list(debts, people), store.people.joint()]);
    return { people, balances: balances(people, debts), trips, joint };
  },
} satisfies Record<string, (store: LedgerStore, day: string) => Promise<unknown>>;

export type ViewName = keyof typeof builders;
type ViewOf<N extends ViewName> = Awaited<ReturnType<(typeof builders)[N]>>;

/** One list, as it is on the day it is where you live. Balances without exchange rates (the rates service was down) aren't kept. */
export async function view<N extends ViewName>(store: LedgerStore, name: N, at: string | Date = new Date()): Promise<ViewOf<N>> {
  const day = typeof at === "string" ? at : dayOf(at, (await store.know()).timeZone);
  return once(store, `${name}|${day}`, () => builders[name](store, day) as Promise<ViewOf<N>>, (made) => name !== "balances" || !!(made as { ratesDate?: string | null }).ratesDate);
}
