/**
 * Neon side of subscriptions, the net worth curve and monthly reports.
 */
import { daysBefore } from "../util";
import { fetchRates } from "../balances";
import { buildMonthlyReport, monthEnd, addMonths, type MonthlyReport } from "../monthly-report";
import { recordFromSummary, worthOn, worthSeries, type RecordedDay } from "../networth";
import { summarizeSubscriptions, type SubscriptionSummary } from "../subscriptions";
import type { NeonStore } from "./neon-store";


/** Subscriptions and fixed costs as of `today`, from the recurring table and 13 months of rows. */
export async function loadSubscriptions(store: NeonStore, today: string): Promise<SubscriptionSummary> {
  const [recurring, rows, know] = await Promise.all([store.recurring.list(), store.rows.list({ from: daysBefore(today, 400), to: today }), store.know()]);
  return summarizeSubscriptions(recurring, rows, today, undefined, know.tags);
}

/** Saves today's net worth (your share of every account). The bank-sync cron calls this twice a day. */
export async function recordNetWorth(store: NeonStore, today: string, f?: typeof fetch) {
  const { summary } = await store.balances.summary(today, f);
  const r = recordFromSummary(summary);
  await store.db.query(
    `insert into net_worth_daily (date, total_eur, accounts, missing) values ($1, $2, $3, $4)
     on conflict (owner_id, date) do update set total_eur = excluded.total_eur, accounts = excluded.accounts, missing = excluded.missing, updated_at = now()`,
    [r.date, r.total, JSON.stringify(r.accounts), r.missing],
  );
  return r;
}

/** Until migration 0004 is applied the tables are missing: read as empty, so the app keeps working. */
const missingTable = (e: unknown) => /relation .*(net_worth_daily|monthly_reports).* does not exist/i.test(String((e as Error)?.message ?? e));
async function readOr<T>(p: Promise<T>, empty: T): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (missingTable(e)) return empty;
    throw e;
  }
}

export async function recordedDays(store: NeonStore, from: string, to: string): Promise<RecordedDay[]> {
  const rows = await readOr(store.db.query(`select date::text, total_eur::float8 as total from net_worth_daily where date between $1 and $2 order by date`, [from, to]), []);
  return rows.map((r) => ({ date: r.date, total: Number(r.total) }));
}

/** Daily net worth from `from` to `to`: recorded days as saved, the rest rebuilt. */
export async function loadWorth(store: NeonStore, from: string, to: string, f?: typeof fetch) {
  const [{ snaps, rows }, recorded, defs, know] = await Promise.all([store.balances.history(from), recordedDays(store, from, to), store.accounts.list(), store.know()]);
  const rates = await fetchRates(know.currency, defs, f);
  return { points: worthSeries(snaps, rows, rates.rates, from, to, defs, recorded), recordedFrom: recorded[0]?.date ?? null };
}

/** Net worth at the end of the month before and at the end of `month` (or today, while it runs). */
async function worthForMonth(store: NeonStore, month: string, today: string, f?: typeof fetch) {
  const start = daysBefore(`${month}-01`, 1);
  const end = monthEnd(month) < today ? monthEnd(month) : today;
  const [{ snaps, rows }, recorded, defs, know] = await Promise.all([store.balances.history(start), recordedDays(store, start, end), store.accounts.list(), store.know()]);
  const rates = await fetchRates(know.currency, defs, f);
  const at = (d: string) => recorded.find((r) => r.date === d)?.total ?? worthOn(snaps, rows, rates.rates, d, defs).total;
  if (!snaps.length) return null;
  return { start: at(start), end: at(end) };
}

/** Works out the report for `month` (not saved). */
export async function makeMonthlyReport(store: NeonStore, month: string, now = new Date(), f?: typeof fetch): Promise<MonthlyReport> {
  const today = now.toISOString().slice(0, 10);
  const end = monthEnd(month) < today ? monthEnd(month) : today;
  // Rows from January (year to date) or 4 months back, whichever is earlier, up to the month's end.
  const jan = `${month.slice(0, 4)}-01-01`;
  const back = `${addMonths(month, -4)}-01`;
  const from = jan < back ? jan : back;
  // Subscriptions as they looked at the end of the month, so "stopped" and "next" fit the month.
  const [rows, recurring, netWorth, know] = await Promise.all([
    store.rows.list({ from: from, to: end }),
    store.recurring.list(),
    worthForMonth(store, month, today, f).catch(() => null),
    store.know(),
  ]);
  const subRows = await store.rows.list({ from: daysBefore(end, 400), to: end });
  const subs = summarizeSubscriptions(recurring, subRows, end, undefined, know.tags);
  return buildMonthlyReport({ month, rows, subscriptions: subs.items, netWorth, now, know });
}

export async function saveMonthlyReport(store: NeonStore, report: MonthlyReport) {
  await store.db.query(
    `insert into monthly_reports (month, data) values ($1, $2)
     on conflict (owner_id, month) do update set data = excluded.data, updated_at = now()`,
    [report.month, JSON.stringify(report)],
  );
  return report;
}

export async function getMonthlyReport(store: NeonStore, month: string): Promise<MonthlyReport | null> {
  const [r] = await readOr(store.db.query(`select data from monthly_reports where month = $1`, [month]), []);
  if (!r) return null;
  return typeof r.data === "string" ? JSON.parse(r.data) : r.data;
}

export async function listMonthlyReports(store: NeonStore) {
  const rows = await readOr(store.db.query(`select month, updated_at from monthly_reports order by month desc`), []);
  return rows.map((r) => ({ month: r.month as string, savedAt: new Date(r.updated_at).toISOString() }));
}

/** The 1st of the month: make and save last month's report. */
export async function monthlyReportCron(store: NeonStore, now = new Date(), f?: typeof fetch) {
  const month = addMonths(now.toISOString().slice(0, 7), -1);
  const report = await makeMonthlyReport(store, month, now, f);
  await saveMonthlyReport(store, report);
  return { month, spending: report.totals.spending, story: report.story.length };
}

