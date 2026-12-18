/**
 * The read side. Facts, judgments and things are the truth, and projecting them (core/project.ts) needs all of
 * them: a few MB for a real household. Reads don't need that every time: the rows and the report only change
 * when the core does. So the projected rows and a summary are saved in read_rows / read_state, with a stamp of
 * the core they were built from. A read checks the stamp in the same round trip as the lookup; when the core
 * changed (any writer: a request, a cron, the demo reset), it rebuilds once and reads again. Nothing has to
 * remember to refresh it, and it never serves rows older than the core.
 */
import type { Db, Statement } from "./client";
import { buildReport, type CategoryTags, type Report, type ReportKnow, type Txn } from "../report";

/** Bump when the projection or report code changes what it builds: every user's read side is rebuilt on next read. */
export const READ_MODEL_VERSION = 1;

/** A stamp of the core: changes whenever a fact, judgment or thing is added, changed, undone or removed. */
const STAMP = `concat_ws('|', ${READ_MODEL_VERSION},
  (select count(*) || ',' || coalesce(max(updated_at)::text, '') from facts),
  (select count(*) || ',' || coalesce(max(created_at)::text, '') || ',' || coalesce(max(undone_at)::text, '') from judgments),
  (select count(*) || ',' || coalesce(max(updated_at)::text, '') from things))`;
export const STAMP_SQL = `select ${STAMP} as v`;

/** What the ledger screen needs besides the rows. */
export interface LedgerSummary {
  /** Built from every row (so paybacks find their group in any month). */
  report: Report;
  /** Category options: the ones you made and the ones rows use. */
  categories: string[];
  tags?: CategoryTags;
}

/** What a rebuild reads: the full view, through the usual tally operations. */
export interface ReadSource {
  rows: { list(): Promise<Txn[]> };
  categories: { list(): Promise<string[]> };
  know(): Promise<ReportKnow>;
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

/** Build the read side from the core (`stamp` is the core it is built from, read before the core). */
function rebuild(db: Db, src: ReadSource, stamp: string): Promise<void> {
  return once(db, `rows\u0000${stamp}`, async () => {
    const [rows, cats, know] = await Promise.all([src.rows.list(), src.categories.list(), src.know()]);
    const report = buildReport(rows, know);
    const summary: LedgerSummary = { report, categories: [...new Set([...cats, ...report.categories])].sort(), tags: know.tags };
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
        params: [JSON.stringify(rows.filter((r) => r.date)), stamp],
      },
      {
        text: `insert into read_state (source, summary) values ($1, $2::jsonb)
               on conflict (owner_id) do update set source = excluded.source, summary = excluded.summary, built_at = now()`,
        params: [stamp, JSON.stringify(summary)],
      },
    ]);
  });
}

/** Rebuild the saved rows and summary now if the core moved since they were built (the Worker warms with it). */
export async function freshen(db: Db, src: ReadSource): Promise<void> {
  const [[stamp], [state]] = await db.batch([{ text: STAMP_SQL }, { text: "select source from read_state" }]);
  if (state?.source !== stamp.v) await rebuild(db, src, stamp.v);
}

/** Rows (one query on read_rows) plus the summary, from a read side that matches the core. */
async function read(db: Db, src: ReadSource, rowsQuery: Statement): Promise<{ rows: Txn[]; summary: LedgerSummary }> {
  const [[stamp], [state], rows] = await db.batch([{ text: STAMP_SQL }, { text: "select source, summary from read_state" }, rowsQuery]);
  if (state && state.source === stamp.v) return { rows: rows!.map((r) => r.data), summary: state.summary };
  await rebuild(db, src, stamp.v);
  const [[again], rows2] = await db.batch([{ text: "select summary from read_state" }, rowsQuery]);
  return { rows: rows2!.map((r) => r.data), summary: again.summary };
}

/** The rows dated from..to ("YYYY-MM-DD", both included), newest first, and the summary. */
export const readLedger = (db: Db, src: ReadSource, range: { from: string; to: string }) =>
  read(db, src, { text: "select data from read_rows where date between $1::date and $2::date order by pos", params: [range.from, range.to] });

/** One month's rows ("YYYY-MM") and the summary. */
export const readMonth = (db: Db, src: ReadSource, month: string) =>
  read(db, src, { text: "select data from read_rows where month = $1 order by pos", params: [month] });

/**
 * A saved answer of one read (`name`), valid for one core (its stamp) and one day (`day`, for answers that
 * depend on today: next charges, balances). A read is one round trip; when the core or the day moved, `build`
 * runs once (requests that arrive together share it) and its answer is saved for the next read, unless `keep`
 * says it is incomplete (e.g. exchange rates were unreachable): then the next read tries again.
 */
export async function readView<T>(db: Db, name: string, day: string, build: () => Promise<T>, keep: (data: T) => boolean = () => true): Promise<T> {
  const [[stamp], [saved]] = await db.batch([{ text: STAMP_SQL }, { text: "select source, data from read_views where name = $1", params: [name] }]);
  const source = `${stamp.v}|${day}`;
  if (saved && saved.source === source) return saved.data as T;
  return once(db, `view\u0000${name}\u0000${source}`, async () => {
    const data = await build();
    if (!keep(data)) return data;
    // Saved only if the core didn't move while building (else the next read builds from the newer core).
    await db.query(
      `insert into read_views (name, source, data)
       select $1, $2, $3::jsonb where ${STAMP} || '|' || $4 = $2
       on conflict (owner_id, name) do update set source = excluded.source, data = excluded.data, built_at = now()`,
      [name, source, JSON.stringify(data ?? null), day],
    );
    return data;
  });
}
