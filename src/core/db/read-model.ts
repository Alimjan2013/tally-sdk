/**
 * The read side. Facts, judgments and things are the truth, and projecting them (core/project.ts) needs all of
 * them: a few MB for a real household. Reads don't need that every time: the rows and the report only change
 * when the core does. So the projected rows and a summary are saved in read_rows / read_state, with a stamp of
 * the core they were built from. A read checks the stamp in the same round trip as the lookup; when the core
 * changed (any writer: a request, a cron, the demo reset), it rebuilds once and reads again. Nothing has to
 * remember to refresh it, and it never serves rows older than the core.
 */
import { dayOf } from "../util";
import type { Db, Statement } from "./client";
import { buildReport, type CategoryTags, type Report, type ReportKnow, type Txn } from "../report";
import { dropOther, stampOfLoaded } from "./core";
import { STAMP, STAMP_SQL } from "./stamp";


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

/** What a rebuild reads: the full view, through the usual tally operations. */
export interface ReadSource {
  rows: { list(): Promise<Txn[]> };
  categories: { list(): Promise<string[]> };
  know(): Promise<ReportKnow & { currency: string }>;
}

/** Builds in progress, by user and what they build: requests that arrive together share one. */
const inFlight = new Map<string, Promise<unknown>>();
function once<T>(db: Db, what: string, build: () => Promise<T>): Promise<T> {
  const k = `${db.user ?? ""}\u0000${what}`;
  let p = inFlight.get(k) as Promise<T> | undefined;
  if (!p) {
    p = build().finally(() => inFlight.delete(k));
    inFlight.set(k, p);
  }
  return p;
}

/** What each user's read side holds, as this Worker last built it: the same answer without sending the rows again. */
const held = new Map<string, Ledger & { source: string }>();
const HELD_MAX = 3;
function hold(db: Db, source: string, ledger: Ledger): Ledger {
  if (db.user) {
    held.delete(db.user);
    held.set(db.user, { source, ...ledger });
    while (held.size > HELD_MAX) held.delete(held.keys().next().value!);
  }
  return ledger;
}

/** Build the read side from the core (`stamp` is the core it is built from, read before the core). */
function rebuild(db: Db, src: ReadSource, stamp: string): Promise<Ledger> {
  return once(db, `rows\u0000${stamp}`, async () => {
    // Others may be waiting for this build under `stamp` (`once`), so it is never made from an older core.
    await dropOther(db, stamp);
    const [all, cats, know] = await Promise.all([src.rows.list(), src.categories.list(), src.know()]);
    const report = buildReport(all, know);
    // A write may have come in since `stamp` was read: the rows are kept under the stamp of the core they came from.
    stamp = (await stampOfLoaded(db)) ?? stamp;
    const rows = all.filter((r) => r.date);
    const summary: LedgerSummary = { report, categories: [...new Set([...cats, ...report.categories])].sort(), tags: know.tags, currency: know.currency };
    await db.transaction([
      // One rebuild per user at a time; the second finds the first's result.
      { text: "select pg_advisory_xact_lock(hashtext('tally-read:' || coalesce(current_setting('tally.user_id', true), '')))" },
      // A rebuild that waited for another one of the same core has nothing left to do.
      { text: "delete from read_rows where not exists (select 1 from read_state where source = $1)", params: [stamp] },
      {
        text: `insert into read_rows (id, pos, month, date, data)
               select (x->>'id')::uuid, (o - 1)::int, left(x->>'date', 7), (x->>'date')::date, x
               from jsonb_array_elements($1::jsonb) with ordinality as e(x, o)
               where not exists (select 1 from read_state where source = $2)`,
        params: [JSON.stringify(rows), stamp],
      },
      {
        text: `insert into read_state (source, summary) values ($1, $2::jsonb)
               on conflict (owner_id) do update set source = excluded.source, summary = excluded.summary, built_at = now()`,
        params: [stamp, JSON.stringify(summary)],
      },
    ]);
    return hold(db, stamp, { rows, summary });
  });
}

/** Rebuild the saved rows and summary now if the core moved since they were built (the Worker warms with it). */
export async function freshen(db: Db, src: ReadSource): Promise<void> {
  const [[stamp], [state]] = await db.batch([{ text: STAMP_SQL }, { text: "select source from read_state" }]);
  if (state?.source !== stamp.v) await rebuild(db, src, stamp.v);
}

/** The rows that pass, plus the summary, from a read side that matches the core (`stamp`: what it matched). */
async function read(db: Db, src: ReadSource, stamp: string | undefined, rowsQuery: Statement, pass: (r: Txn) => boolean): Promise<Ledger> {
  stamp ??= await ledgerStamp(db);
  const here = db.user ? held.get(db.user) : undefined;
  if (here?.source === stamp) return { rows: here.rows.filter(pass), summary: here.summary };
  const [[state], rows] = await db.batch([{ text: "select source, summary from read_state where source = $1", params: [stamp] }, rowsQuery]);
  if (state) return { rows: rows!.map((r) => r.data), summary: state.summary };
  const built = await rebuild(db, src, stamp);
  return { rows: built.rows.filter(pass), summary: built.summary };
}

/** The stamp the ledger is at now: while it stays the same, so does every answer below. */
export const ledgerStamp = async (db: Db): Promise<string> => (await db.query<{ v: string }>(STAMP_SQL))[0]!.v;

/** The rows dated from..to ("YYYY-MM-DD", both included), newest first, and the summary. `stamp`: from `ledgerStamp`, when just read. */
export const readLedger = (db: Db, src: ReadSource, range: { from: string; to: string }, stamp?: string) =>
  read(db, src, stamp, { text: "select data from read_rows where date between $1::date and $2::date order by pos", params: [range.from, range.to] }, (r) => r.date >= range.from && r.date <= range.to);

/** One month's rows ("YYYY-MM") and the summary. */
export const readMonth = (db: Db, src: ReadSource, month: string) =>
  read(db, src, undefined, { text: "select data from read_rows where month = $1 order by pos", params: [month] }, (r) => r.date.slice(0, 7) === month);

/** Which payments to look for. Everything given has to match. */
export interface RowFilter {
  /** "YYYY-MM-DD", both included. */
  from: string;
  to: string;
  /** In the name, the bank's text, the notes or the category; upper and lower case are the same. */
  /** Several: any of them. */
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

/** The payments that match, newest first. The database picks them, so only those are sent. */
export function findRows(db: Db, src: ReadSource, f: RowFilter): Promise<Ledger> {
  // Each condition twice: for the database, and for the rows this Worker still holds.
  const params: unknown[] = [f.from, f.to];
  const where = ["date between $1::date and $2::date"];
  const passes: ((r: Txn) => boolean)[] = [(r) => r.date >= f.from && r.date <= f.to];
  const given = (value: unknown) => `$${params.push(value)}`;
  const texts = [f.text ?? []].flat().map((x) => x.toLowerCase());
  if (texts.length) {
    const fields = ["name", "bankName", "notes", "category"] as const;
    where.push(`(${texts.flatMap((text) => fields.map((x) => `position(${given(text)}::text in lower(coalesce(data->>'${x}', ''))) > 0`)).join(" or ")})`);
    passes.push((r) => texts.some((text) => fields.some((x) => (r[x] ?? "").toLowerCase().includes(text))));
  }
  if (f.amount !== undefined) {
    // Half a cent more, so a difference of exactly `within` counts whatever the floats say.
    const most = Math.abs(f.amount) + (f.within ?? 0) + 0.005;
    const least = Math.abs(f.amount) - (f.within ?? 0) - 0.005;
    const near = (x: string) => `abs((data->>'${x}')::float8) between ${given(least)}::float8 and ${given(most)}::float8`;
    where.push(`(${near("amountHome")} or ${near("origAmount")})`);
    passes.push((r) => [r.amountHome, r.origAmount].some((a) => a != null && Math.abs(a) >= least && Math.abs(a) <= most));
  }
  if (f.account) {
    where.push(`data->>'account' = ${given(f.account)}`);
    passes.push((r) => r.account === f.account);
  }
  if (f.category !== undefined) {
    where.push(`coalesce(data->>'category', '') = ${given(f.category)}`);
    passes.push((r) => (r.category ?? "") === f.category);
  }
  if (f.event) {
    where.push(`${given(f.event)}::text = data->>'trip'`);
    passes.push((r) => r.trip === f.event);
  }
  if (f.needsReview) {
    where.push("(data->>'needsReview')::boolean");
    passes.push((r) => r.needsReview);
  }
  return read(db, src, undefined, { text: `select data from read_rows where ${where.join(" and ")} order by pos`, params }, (r) => passes.every((p) => p(r)));
}

/** The date of each account's last payment, counted in the database: no rows are sent for it. */
export async function lastPayments(db: Db, src: ReadSource): Promise<Map<string, string>> {
  await readMonth(db, src, "0000-00"); // no such month: it only sees to it that the saved rows are of now
  const rows = await db.query<{ account: string; last: string }>("select data->>'account' as account, max(date)::text as last from read_rows group by 1");
  return new Map(rows.map((r) => [r.account, r.last]));
}

/** The time zone you told tally (core/time-zone.ts), without reading the rest. */
const ZONE_SQL = "select data->>'value' as zone from things where type = 'setting' and key = 'timeZone' and not archived";

/**
 * A saved answer of one read (`name`), valid for one core (its stamp) and one day (`day`, for answers that
 * depend on today: next charges, balances; a moment instead of a day is the day it is then where you live). A read is one round trip; when the core or the day moved, `build`
 * runs once (requests that arrive together share it) and its answer is saved for the next read, unless `keep`
 * says it is incomplete (e.g. exchange rates were unreachable): then the next read tries again.
 */
export async function readView<T>(db: Db, name: string, at: string | Date, build: (day: string) => Promise<T>, keep: (data: T) => boolean = () => true): Promise<T> {
  const [[stamp], [saved], [said]] = await db.batch([{ text: STAMP_SQL }, { text: "select source, data from read_views where name = $1", params: [name] }, { text: ZONE_SQL }]);
  const day = typeof at === "string" ? at : dayOf(at, said?.zone);
  const source = `${stamp.v}|${day}`;
  if (saved && saved.source === source) return saved.data as T;
  return once(db, `view\u0000${name}\u0000${source}`, async () => {
    await dropOther(db, stamp.v);
    const data = await build(day);
    if (!keep(data)) return data;
    // Kept under the stamp of the core the answer came from (see rebuild).
    const built = `${(await stampOfLoaded(db)) ?? stamp.v}|${day}`;
    // Saved only if the core didn't move while building (else the next read builds from the newer core).
    await db.query(
      `insert into read_views (name, source, data)
       select $1, $2, $3::jsonb where ${STAMP} || '|' || $4 = $2
       on conflict (owner_id, name) do update set source = excluded.source, data = excluded.data, built_at = now()`,
      [name, built, JSON.stringify(data ?? null), day],
    );
    return data;
  });
}
