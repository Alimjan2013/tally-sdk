/**
 * Checks tally runs on itself, shown at the top of the Inbox until they are fixed or seen:
 *   - balance_gap:      a bank or statement balance that doesn't match the last balance + the rows since
 *   - balance_negative: tally's balance of a cash account went below zero (rows are missing)
 *   - balance_stale:    no balance for weeks (calibrate, import or sync)
 *   - bank_expiring:    a bank connection's consent ends within a week
 *   - job_failed:       a bank sync, the judgment engine, the backup or the Notion copy failed
 *   - bank_rows_off:    a connected bank account whose lines tally doesn't import (say where they go, or "Seen it")
 *   - money_unseen:     money converted into a currency that tally has no lines in on that account afterwards
 *   - bills_missing:    last month's bills aren't all in, for an account whose lines come only from files
 * The last three catch missing lines before a total is wrong: tally can't see what it isn't given.
 * The daily check (cron) opens what it finds and resolves what is gone. "Seen it" dismisses an
 * alert for good; the same problem (same kind, subject and ref) doesn't come back.
 */
import { DEFAULT_CURRENCY, formatMoney } from "./currency";
import { DAY, r2, addDays, daysBetween } from "./util";
import type { Db } from "./db/client";
import { cashNames, type AccountDef } from "./accounts";
import { toBalanceAccounts, movements, type BalanceKey, type BalanceRow, type Snapshot } from "./balances";
import { CONVERSION } from "./fx";
import type { Fact } from "./project";
import { missingMonths } from "./start-account";

export const ALERT_KINDS = ["balance_gap", "balance_negative", "balance_stale", "bank_expiring", "job_failed", "bank_rows_off", "money_unseen", "bills_missing"] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

/** Names of the scheduled jobs, as their alerts show them. */
export const JOB = { sync: "Bank sync", engine: "Judgment engine", check: "Daily check", backup: "Monthly backup", mirror: "Notion copy", netWorth: "Net worth record", report: "Monthly report" } as const;

export interface Found {
  kind: AlertKind;
  subject: string;
  ref: string;
  detail: Record<string, unknown>;
}

export interface Alert extends Found {
  id: string;
  status: "open" | "resolved" | "dismissed";
  times: number;
  firstSeen: string;
  lastSeen: string;
  title: string;
  text: string;
}

/** Bank balances can lag the rows by a day (pending card payments), so only check balances this old. */
export const SETTLE_DAYS = 2;
/** How far back gaps are looked for. */
export const GAP_WINDOW_DAYS = 45;
/** No balance for this long: ask for one. */
export const STALE_DAYS = 35;

/** The gap a balance may have before it is a problem: cents for bank accounts, more where interest and markets move it. */
export function tolerance(account: BalanceKey, reported: number, defs: AccountDef[]) {
  const src = defs.find((a) => a.name === account)?.source;
  return src === "deposits" ? Math.max(25, Math.abs(reported) * 0.02) : 1;
}

/** How far the rate on the day of a move can be from today's. */
const RATE_DRIFT = 0.03;

const ordered = (snaps: Snapshot[]) => [...snaps].sort((a, b) => a.date.localeCompare(b.date) || a.created.localeCompare(b.created));

/**
 * Balance problems, worked out again from today's rows (so a row that arrived late fixes an earlier gap).
 * Each statement balance (from the bank or an imported CSV) is checked against the balance before it
 * plus the rows in between.
 */
export function checkBalances(snapsIn: Snapshot[], rows: BalanceRow[], today: string, defs: AccountDef[], rates: Record<string, number>): Found[] {
  const out: Found[] = [];
  // Accounts that hold only cash can't go below zero.
  const cash = cashNames(defs);
  for (const a of toBalanceAccounts(defs)) {
    const snaps = ordered(snapsIn.filter((s) => s.account === a.key));
    const moves = rows.flatMap((r) => movements(r, defs, rates).filter((m) => m.account === a.key).map((m) => ({ ...m, date: r.date })));
    const between = (from: string, to: string) => {
      let sum = 0;
      let n = 0;
      let off = 0;
      for (const m of moves) if (m.date > from && m.date <= to) (sum += m.amount), n++, (off += m.converted ? Math.abs(m.amount) * RATE_DRIFT : 0);
      return { sum: r2(sum), n, off };
    };
    // Gaps
    for (let i = 1; i < snaps.length; i++) {
      const s = snaps[i];
      if (s.source !== "Statement" || s.date > addDays(today, -SETTLE_DAYS) || s.date < addDays(today, -GAP_WINDOW_DAYS)) continue;
      const prev = snaps[i - 1];
      const mv = between(prev.date, s.date);
      const expected = r2(prev.balance + mv.sum);
      const gap = r2(s.balance - expected);
      if (Math.abs(gap) < tolerance(a.key, s.balance, defs) + mv.off) continue;
      // A balance read part-way through a day can miss rows that were booked later that day (transfers
      // still on their way, card payments pending). Then the balance after it looks off too, when
      // measured from the early one. So a gap is not real if this balance adds up from an earlier balance,
      // or if a later balance adds up from the same starting point: the rows were fine, a balance was just early.
      const adds = (from: Snapshot, to: Snapshot) => {
        const m = between(from.date, to.date);
        return Math.abs(r2(to.balance - r2(from.balance + m.sum))) < tolerance(a.key, to.balance, defs) + m.off;
      };
      const settled = snaps.slice(0, i - 1).some((p) => adds(p, s)) || snaps.slice(i + 1).some((t) => t.source === "Statement" && adds(prev, t));
      if (settled) continue;
      out.push({
        kind: "balance_gap",
        subject: a.key,
        ref: s.id,
        detail: { date: s.date, from: prev.date, fromBalance: prev.balance, rows: mv.n, expected, reported: s.balance, gap, currency: a.currency },
      });
    }
    const last = snaps.at(-1);
    // Below zero now
    if (last && cash.includes(a.key)) {
      const now = r2(last.balance + between(last.date, today).sum);
      if (now < -1) out.push({ kind: "balance_negative", subject: a.key, ref: last.id, detail: { balance: now, from: last.date, fromBalance: last.balance, currency: a.currency } });
    }
    // Old
    const age = last ? daysBetween(last.date, today) : null;
    if (age === null || age > STALE_DAYS) out.push({ kind: "balance_stale", subject: a.key, ref: last?.id ?? "none", detail: { last: last?.date ?? null, days: age, source: a.source } });
  }
  return out;
}

export interface ConnectionState {
  id: string;
  bank: string;
  status: string;
  validUntil: string | null;
  lastError: string | null;
  lastSyncAt: string | null;
}

/** Bank connections that failed to sync or are about to need a new consent. */
export function checkConnections(conns: ConnectionState[], now: Date): Found[] {
  const out: Found[] = [];
  for (const c of conns) {
    if (c.lastError || c.status === "expired")
      out.push({ kind: "job_failed", subject: `Bank sync · ${c.bank}`, ref: c.id, detail: { error: c.lastError ?? "The consent ended.", expired: c.status === "expired", lastSyncAt: c.lastSyncAt } });
    if (c.status === "active" && c.validUntil) {
      const left = Math.floor((Date.parse(c.validUntil) - now.getTime()) / DAY);
      if (left <= 7) out.push({ kind: "bank_expiring", subject: c.bank, ref: `${c.id}|${c.validUntil.slice(0, 10)}`, detail: { validUntil: c.validUntil, days: Math.max(0, left) } });
    }
  }
  return out;
}

export interface BankAccountState {
  uid: string;
  iban: string | null;
  name: string | null;
  currency: string | null;
  ledgerAccount: string | null;
}

/**
 * Connected bank accounts whose lines don't come in. A new account starts that way (a statement may bring its
 * lines instead), so say where they go, or "Seen it" if you leave them out on purpose. Keyed by IBAN, so the
 * answer outlasts connecting the bank again.
 */
export function checkBankAccounts(conns: (ConnectionState & { accounts: BankAccountState[] })[]): Found[] {
  return conns
    .filter((c) => c.status === "active")
    .flatMap((c) =>
      c.accounts
        .filter((a) => !a.ledgerAccount)
        .map((a) => ({ kind: "bank_rows_off" as const, subject: [c.bank, a.currency].filter(Boolean).join(" "), ref: a.iban ?? a.uid, detail: { bank: c.bank, name: a.name, currency: a.currency } })),
    );
}

/** How far back money_unseen looks. */
export const UNSEEN_WINDOW_DAYS = 60;

/**
 * Money converted into another currency on an account, with no line in that currency on that account on or
 * after the day: where it went is missing (the bank's account in that currency isn't connected or imported).
 * Nothing is counted for it; this only asks. One alert per account and currency.
 */
export function checkConversions(facts: Fact[], today: string, home = DEFAULT_CURRENCY): Found[] {
  const since = addDays(today, -UNSEEN_WINDOW_DAYS);
  const seen = new Map<string, string>(); // account|currency -> last day with a line in that currency
  for (const f of facts) {
    const cur = (f.data.origCurrency ?? home).toUpperCase();
    if (f.type !== "bank" || cur === home) continue;
    const key = `${f.account}|${cur}`;
    if ((seen.get(key) ?? "") < f.date) seen.set(key, f.date);
  }
  const open = new Map<string, Found>();
  for (const f of facts) {
    const m = f.type === "bank" && f.amount != null && f.amount < 0 && f.date >= since ? CONVERSION.exec(f.data.bankText ?? "") : null;
    if (!m || m[2].toUpperCase() !== home) continue;
    const cur = m[4].toUpperCase();
    const key = `${f.account}|${cur}`;
    if ((seen.get(key) ?? "") >= f.date) continue;
    const a = open.get(key) ?? { kind: "money_unseen" as const, subject: `${f.account} ${cur}`, ref: key, detail: { account: f.account, currency: cur, home, eur: 0, count: 0, first: f.date, last: f.date } };
    const d = a.detail as { eur: number; count: number; first: string; last: string };
    d.eur = r2(d.eur - f.amount!);
    d.count++;
    if (f.date < d.first) d.first = f.date;
    if (f.date > d.last) d.last = f.date;
    open.set(key, a);
  }
  return [...open.values()];
}

/** What an account's file-only sources still owe for last month. A source has `after` (its last day in tally) or `months` (bills not in). */
export interface MissingBill {
  label: string;
  after?: string;
  months?: string[];
}

/**
 * From the 1st: the bills that would make last month whole, for each account whose lines come from files you bring
 * and that counts. Without them the month looks too cheap. One notice per account and month: it shrinks as the
 * files come in, ends with the last, and "Seen it" ends it for that month (nothing was paid that way).
 * A source with one bill a month (`monthly`) is asked only for bills already made by the end of that month.
 */
export function checkBills(accounts: AccountDef[], sourceOf: (id: string) => { label: string; monthly?: boolean } | undefined, today: string): Found[] {
  const monthEnd = addDays(`${today.slice(0, 7)}-01`, -1);
  return accounts.flatMap((a) => {
    if (!a.countsFrom || a.countsFrom > monthEnd) return [];
    const bills = [...new Set((a.covered ?? []).map((p) => p.source))].flatMap((id): MissingBill[] => {
      const source = sourceOf(id);
      if (!source) return [];
      if (source.monthly) {
        const months = missingMonths(a, id, [], monthEnd);
        return months.length ? [{ label: source.label, months }] : [];
      }
      const after = a.covered!.filter((p) => p.source === id).map((p) => p.to).sort().at(-1)!;
      return after < monthEnd ? [{ label: source.label, after }] : [];
    });
    return bills.length ? [{ kind: "bills_missing" as const, subject: a.name, ref: monthEnd.slice(0, 7), detail: { month: monthEnd.slice(0, 7), bills } }] : [];
  });
}

// ---------- storage ----------

/**
 * Saves what a check found: new problems open, ones seen again stay open (or dismissed), and open
 * ones of these kinds that weren't found are resolved. `subjects` limits resolving to one job.
 */
export async function saveFound(db: Db, kinds: AlertKind[], found: Found[], subjects?: string[]) {
  const stmts: { text: string; params: unknown[] }[] = found.map((f) => ({
    text: `insert into alerts (kind, subject, ref, detail) values ($1, $2, $3, $4)
           on conflict (owner_id, kind, subject, ref) do update set detail = excluded.detail, last_seen = now(),
             times = alerts.times + 1,
             status = case when alerts.status = 'dismissed' then 'dismissed' else 'open' end,
             resolved_at = case when alerts.status = 'dismissed' then alerts.resolved_at else null end`,
    params: [f.kind, f.subject, f.ref, JSON.stringify(f.detail)],
  }));
  const keys = found.map((f) => `${f.kind}\u001f${f.subject}\u001f${f.ref}`);
  stmts.push({
    text: `update alerts set status = 'resolved', resolved_at = now()
           where status = 'open' and kind = any($1::text[]) and ($3::text[] is null or subject = any($3::text[]))
             and not (kind || chr(31) || subject || chr(31) || ref = any($2::text[]))`,
    params: [kinds, keys, subjects ?? null],
  });
  await db.transaction(stmts);
  return { found: found.length };
}

/** Runs a job and keeps its alert: failures open (or count up) "<job> failed", a success resolves it. */
export async function recordJob<T>(db: Db | null, job: string, fn: () => Promise<T>): Promise<T> {
  try {
    const r = await fn();
    if (db) await saveFound(db, ["job_failed"], [], [job]).catch((e) => console.error("alert not saved", e));
    return r;
  } catch (e) {
    const error = ((e as Error)?.message ?? String(e)).slice(0, 500);
    if (db) await saveFound(db, ["job_failed"], [{ kind: "job_failed", subject: job, ref: "", detail: { error, at: new Date().toISOString() } }], []).catch((x) => console.error("alert not saved", x));
    throw e;
  }
}

/**
 * Keeps one alert per pipeline step ("Judgment engine · rules"): a step that failed opens it, a step that ran
 * resolves it, and steps that didn't run are left alone. The pipeline goes on after a failed step, so without
 * this nobody would hear of it. Returns `out` as it came.
 */
export async function recordSteps<T extends Record<string, unknown>>(db: Db, out: T): Promise<T> {
  const subject = (step: string) => `${JOB.engine} · ${step}`;
  const error = (r: unknown) => (r as { error?: string; modelError?: string } | null)?.error ?? (r as { modelError?: string } | null)?.modelError;
  const found: Found[] = Object.entries(out)
    .filter(([, r]) => error(r))
    .map(([step, r]) => ({ kind: "job_failed", subject: subject(step), ref: "", detail: { error: error(r)!.slice(0, 500), at: new Date().toISOString() } }));
  await saveFound(db, ["job_failed"], found, Object.keys(out).map(subject)).catch((e) => console.error("alert not saved", e));
  return out;
}

/** One alert per bank line that can't be read, so a payment never just goes missing. It stays until you've seen it. */
export async function recordUnread(db: Db, unread: string[]) {
  if (!unread.length) return;
  const found: Found[] = unread.map((line) => ({ kind: "job_failed", subject: "Reading a bank line", ref: line.slice(0, 200), detail: { error: `It is not in your totals, add it by hand: ${line}`.slice(0, 500) } }));
  await saveFound(db, ["job_failed"], found, []);
}

/** A balance can be below zero: keep its sign ("−€7.29"). */
const signed = (n: unknown, cur = DEFAULT_CURRENCY) => formatMoney(Number(n), cur);
const money = (n: unknown, cur = DEFAULT_CURRENCY) => formatMoney(Math.abs(Number(n)), cur);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "2026-11-27" -> "27 Nov" */
const day = (d: unknown) => (typeof d === "string" && /^\d{4}-\d{2}-\d{2}/.test(d) ? `${Number(d.slice(8, 10))} ${MONTHS[Number(d.slice(5, 7)) - 1]}` : String(d));

/** Title and one line for the app. */
export function describe(a: Found): { title: string; text: string } {
  const d: any = a.detail;
  switch (a.kind) {
    case "balance_gap":
      return {
        title: `${a.subject} is off by ${d.gap > 0 ? "+" : "−"}${money(d.gap, d.currency)}`,
        text: `On ${day(d.date)} the bank said ${signed(d.reported, d.currency)}, but ${signed(d.fromBalance, d.currency)} on ${day(d.from)} plus ${d.rows} ${d.rows === 1 ? "row" : "rows"} since makes ${signed(d.expected, d.currency)}. ${d.gap > 0 ? "Money came in that tally doesn't have" : "A payment is missing"} (or a row is counted twice).`,
      };
    case "balance_negative":
      return {
        title: `${a.subject} is below zero in tally`,
        text: `${money(d.fromBalance, d.currency)} on ${day(d.from)} plus the rows since makes −${money(d.balance, d.currency)}. Some income is probably missing; import it or calibrate the balance.`,
      };
    case "balance_stale":
      return {
        title: d.last ? `${a.subject}: no balance since ${day(d.last)}` : `${a.subject} has no balance yet`,
        text: d.source === "manual" || d.source === "deposits" ? "Type in what the bank or app shows now, so net worth stays right." : "No statement or bank sync has brought a balance lately. Import one, or calibrate it by hand.",
      };
    case "bank_expiring":
      return { title: `${a.subject} access ends ${d.days === 0 ? "today" : `in ${d.days} ${d.days === 1 ? "day" : "days"}`}`, text: "Connect the bank again on the Accounts page to keep the rows coming." };
    case "bank_rows_off":
      return {
        title: `${d.bank}: the ${d.currency ? `${d.currency} ` : ""}account's lines don't come in`,
        text: `tally reads ${d.name ? `"${d.name}"` : "this account"} at ${d.bank} but doesn't import its lines, so money that passes through it is missing from your totals. Say where its lines go on the Accounts page, or press Seen it if you leave them out on purpose.`,
      };
    case "money_unseen":
      return {
        title: `${money(d.eur, d.home)} went into ${d.currency} on ${d.account}, and tally can't see where it went`,
        text: `${d.count === 1 ? `On ${day(d.first)}` : `${d.count} times since ${day(d.first)}`} ${d.home ?? DEFAULT_CURRENCY} was converted to ${d.currency}, but tally has no ${d.currency} lines from ${d.account} after that, so what the money paid for isn't in your totals. Connect the ${d.account} ${d.currency} account on the Accounts page (or import its statement).`,
      };
    case "bills_missing":
      return {
        title: `${a.subject}: bring in ${MONTHS[Number(d.month.slice(5)) - 1]}'s bills`,
        text: `Until they are in, ${MONTHS[Number(d.month.slice(5)) - 1]} looks cheaper than it was. Still missing: ${(d.bills as MissingBill[]).map((b) => `${b.label} (${b.after ? `after ${day(b.after)}` : b.months!.map((m) => `${MONTHS[Number(m.slice(5)) - 1]} ${m.slice(0, 4)}`).join(", ")})`).join("; ")}. Nothing paid that way? Press Seen it.`,
      };
    case "job_failed":
      return {
        title: d.expired ? `${a.subject.replace(/^Bank sync · /, "")} needs a new consent` : `${a.subject} failed`,
        text: d.expired ? "The bank ended tally's access. Connect it again on the Accounts page." : String(d.error ?? "Unknown error"),
      };
  }
}

export async function listAlerts(db: Db, status: "open" | "all" = "open"): Promise<Alert[]> {
  const rows = await db.query<any>(
    `select id::text, kind, subject, ref, detail, status, times, first_seen::text, last_seen::text from alerts
     ${status === "open" ? "where status = 'open'" : ""} order by last_seen desc limit 100`,
  );
  return rows.map((r) => {
    const f: Found = { kind: r.kind, subject: r.subject, ref: r.ref, detail: typeof r.detail === "string" ? JSON.parse(r.detail) : r.detail };
    return { ...f, id: r.id, status: r.status, times: r.times, firstSeen: r.first_seen, lastSeen: r.last_seen, ...describe(f) };
  });
}

/** "Seen it": the alert stays closed even if the check finds the same problem again. Undo: reopen. */
export async function setAlertStatus(db: Db, id: string, status: "dismissed" | "open") {
  const [r] = await db.query<{ status: string }>("select status from alerts where id = $1", [id]);
  if (!r) throw new Error("no such alert");
  await db.transaction([{ text: "update alerts set status = $2, resolved_at = case when $2 = 'open' then null else now() end where id = $1", params: [id, status] }]);
  return { ok: true, before: r.status };
}
