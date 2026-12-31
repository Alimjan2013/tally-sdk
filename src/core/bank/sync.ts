/**
 * Bank connections (Enable Banking) kept in Neon, and the sync that turns them into tally rows
 * and balance snapshots. The bank rows go through the same import as a CSV statement.
 */
import { addDays } from "../util";
import { withoutCsvDuplicates } from "../dedupe";
import type { Db } from "../db/client";
import { load } from "../db/core";
import type { Txn } from "../report";
import { bankNotesOf } from "../view";
import type { Account, RawRow } from "../types";
import { accountsFrom, knowFrom } from "../know";
import type { Know } from "../rule-engine";
import { balanceTargets, ledgerTargets, pocketTargets, targetOf, type AccountDef } from "../accounts";
import { type BalanceKey, type StatementBalance } from "../balances";
import { b64url, EbError, otherSide, pendingSum, pickBalance, toRawRow, type EbAccount, type EbClient, type EbSession } from "./enable-banking";

/**
 * Where a new bank account goes by default: the balance of your account named like the bank, when the
 * currency matches. Rows are never imported until you switch them on (a statement may already bring them).
 */
export function defaultsFor(aspsp: string, currency: string | null | undefined, defs: AccountDef[]): { ledger: Account | null; balance: BalanceKey | null } {
  const bank = aspsp.toLowerCase().split(/[\s-]+/)[0];
  const acc = defs.find((d) => d.balanceTarget && d.name.toLowerCase().split(/[\s-]+/)[0] === bank && (!currency || d.currency.toUpperCase() === currency.toUpperCase()));
  return { ledger: null, balance: (acc?.name as BalanceKey) ?? null };
}

/** Where a bank account's rows can go: your ledger accounts and their pockets (see AccountDef.pockets). */
export const ledgerTargetsFor = (defs: AccountDef[]) => [...ledgerTargets(defs), ...pocketTargets(defs)];
/** Your accounts (account things). */
export const accountsOf = async (db: Db): Promise<AccountDef[]> => accountsFrom((await load(db)).things);

// ---------- state: signed, so the callback knows the request came from tally ----------

const enc = new TextEncoder();
const hmacKey = (secret: string) => crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
const fromB64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

export async function signState(secret: string, data: { aspsp: string; country: string; user?: string }, now = Date.now()): Promise<string> {
  const payload = b64url(enc.encode(JSON.stringify({ ...data, t: now })));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(payload));
  return `${payload}.${b64url(new Uint8Array(sig))}`;
}

/** The state back from the bank, if tally made it in the last hour. */
export async function readState(secret: string, state: string, now = Date.now()): Promise<{ aspsp: string; country: string; user: string | null } | null> {
  const [payload, sig] = state.split(".");
  if (!payload || !sig) return null;
  try {
    const ok = await crypto.subtle.verify("HMAC", await hmacKey(secret), fromB64u(sig), enc.encode(payload));
    if (!ok) return null;
    const d = JSON.parse(new TextDecoder().decode(fromB64u(payload)));
    if (typeof d.t !== "number" || now - d.t > 3600_000) return null;
    return { aspsp: String(d.aspsp), country: String(d.country), user: typeof d.user === "string" ? d.user : null };
  } catch {
    return null;
  }
}

// ---------- connections ----------

export interface BankAccountRow {
  uid: string;
  connectionId: string;
  bank: string;
  iban: string | null;
  name: string | null;
  currency: string | null;
  ledgerAccount: Account | null;
  balanceAccount: BalanceKey | null;
  syncedFrom: string | null;
  syncedUntil: string | null;
  balance: number | null;
  balanceAt: string | null;
}

export interface BankConnectionRow {
  id: string;
  bank: string;
  country: string;
  sessionId: string;
  validUntil: string | null;
  status: string;
  lastSyncAt: string | null;
  lastError: string | null;
  accounts: BankAccountRow[];
}

const accountLabel = (a: EbAccount) => a.name || a.details || a.product || a.cash_account_type || null;

/** Saves a new bank session and its accounts (with default mappings). */
export async function saveSession(db: Db, s: EbSession, validUntil: string | null) {
  const [c] = await db.query<{ id: string }>(
    `insert into bank_connections (aspsp_name, aspsp_country, session_id, valid_until) values ($1, $2, $3, $4)
     on conflict (session_id) do update set status = 'active', last_error = null returning id::text`,
    [s.aspsp.name, s.aspsp.country, s.session_id, s.access?.valid_until ?? validUntil],
  );
  // An older session for the same bank is replaced, one whose consent ended too: its account uids stop working.
  const old = await db.query<{ id: string; session_id: string }>(
    "select id::text, session_id from bank_connections where aspsp_name = $1 and aspsp_country = $2 and id <> $3 and status in ('active', 'expired')",
    [s.aspsp.name, s.aspsp.country, c.id],
  );
  const defs = await accountsOf(db);
  for (const a of s.accounts ?? []) {
    const d = defaultsFor(s.aspsp.name, a.currency, defs);
    const iban = a.account_id?.iban ?? a.account_id?.other?.identification ?? null;
    // Reconnecting keeps the account's settings and how far it was synced.
    const [prev] = iban
      ? await db.query<any>(
          `select ledger_account, balance_account, synced_from::text, synced_until::text from bank_accounts a join bank_connections c on c.id = a.connection_id
           where a.iban = $1 and c.aspsp_name = $2 order by a.created_at desc limit 1`,
          [iban, s.aspsp.name],
        )
      : [];
    await db.query(
      `insert into bank_accounts (uid, connection_id, iban, name, currency, ledger_account, balance_account, synced_from, synced_until)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       on conflict (uid) do update set connection_id = excluded.connection_id, name = excluded.name, currency = excluded.currency`,
      [a.uid, c.id, iban, accountLabel(a), a.currency ?? null, prev ? prev.ledger_account : d.ledger, prev ? prev.balance_account : d.balance, prev?.synced_from ?? null, prev?.synced_until ?? null],
    );
  }
  for (const o of old) await endConnection(db, o.id, "replaced");
  return { id: c.id, replaced: old.map((o) => o.session_id) };
}

/** The connections you have: not those replaced by a newer one, or unlinked. */
export async function listConnections(db: Db): Promise<BankConnectionRow[]> {
  const cs = await db.query<any>(
    `select id::text, aspsp_name, aspsp_country, session_id, valid_until::text, status, last_sync_at::text, last_error
     from bank_connections where status not in ('replaced', 'revoked') order by created_at`,
  );
  const as = await db.query<any>(
    `select uid, connection_id::text, iban, name, currency, ledger_account, balance_account, synced_from::text, synced_until::text,
            balance::float8, balance_at::text from bank_accounts order by created_at, uid`,
  );
  return cs.map((c) => ({
    id: c.id,
    bank: c.aspsp_name,
    country: c.aspsp_country,
    sessionId: c.session_id,
    validUntil: c.valid_until,
    status: c.status,
    lastSyncAt: c.last_sync_at,
    lastError: c.last_error,
    accounts: as
      .filter((a) => a.connection_id === c.id)
      .map((a) => ({
        uid: a.uid,
        connectionId: a.connection_id,
        bank: c.aspsp_name,
        iban: a.iban,
        name: a.name,
        currency: a.currency,
        ledgerAccount: a.ledger_account,
        balanceAccount: a.balance_account,
        syncedFrom: a.synced_from,
        syncedUntil: a.synced_until,
        balance: a.balance,
        balanceAt: a.balance_at,
      })),
  }));
}

export async function setAccountTargets(db: Db, uid: string, ledger: string | null, balance: BalanceKey | null) {
  const targets = ledgerTargetsFor(await accountsOf(db));
  if (ledger !== null && !targets.includes(ledger)) throw new Error(`ledger account must be one of ${targets.join(", ")} or null`);
  const balances = balanceTargets(await accountsOf(db));
  if (balance !== null && !balances.includes(balance)) throw new Error(`balance account must be one of ${balances.join(", ")} or null`);
  const r = await db.query("update bank_accounts set ledger_account = $2, balance_account = $3 where uid = $1 returning uid", [uid, ledger, balance]);
  if (!r.length) throw new Error("no such bank account");
}

/** Forgets a connection (and asks the bank to end the consent). */
export async function removeConnection(db: Db, eb: EbClient | null, id: string) {
  const [c] = await db.query<{ session_id: string }>("select session_id from bank_connections where id::text = $1", [id]);
  if (!c) throw new Error("no such bank connection");
  if (eb) await eb.deleteSession(c.session_id).catch(() => {});
  await endConnection(db, id, "revoked");
}

/** A connection that no longer syncs: its accounts go, and so do its notices in the Inbox. */
async function endConnection(db: Db, id: string, status: "replaced" | "revoked") {
  await db.query("update bank_connections set status = $2 where id::text = $1", [id, status]);
  await db.query("delete from bank_accounts where connection_id::text = $1", [id]);
  await db.query("update alerts set status = 'resolved', resolved_at = now() where status = 'open' and kind in ('job_failed', 'bank_expiring') and split_part(ref, '|', 1) = $1", [id]);
}

// ---------- sync ----------

export interface SyncDeps {
  db: Db;
  eb: EbClient;
  /** Imports rows the way a statement import does (classify, rules, transfers, receipts). */
  importRows: (rows: RawRow[]) => Promise<unknown>;
  /** Saves balances as statement snapshots. */
  saveBalances: (b: StatementBalance[]) => Promise<unknown>;
  today?: string;
}

export interface SyncResult {
  connections: { bank: string; ok: boolean; error?: string; accounts: { name: string | null; fetched: number; new: number; alreadyFromCsv: number; balance: number | null }[] }[];
  imported: unknown;
  balances: unknown;
}

/** Fetches new transactions and balances from every active connection. */
export async function syncBanks({ db, eb, importRows, saveBalances, today = new Date().toISOString().slice(0, 10) }: SyncDeps): Promise<SyncResult> {
  const all = await listConnections(db);
  const conns = all.filter((c) => c.status === "active");
  const defs = await accountsOf(db);
  const currencyOf = (key: BalanceKey) => defs.find((d) => d.name === key)?.currency ?? "EUR";
  const rows: RawRow[] = [];
  /** How far each account is synced once its rows are saved. */
  const reached: { uid: string; from: string }[] = [];
  const balanceSums = new Map<BalanceKey, { amount: number; currency: string; date: string }>();
  /** Balances with a part missing today: the sum of the other bank accounts isn't the whole, so nothing is saved. */
  const partial = new Set<BalanceKey>();
  const lacks = (accounts: BankAccountRow[]) => accounts.forEach((a) => a.balanceAccount && partial.add(a.balanceAccount));
  for (const c of all) if (c.status !== "active" && !conns.some((o) => o.bank === c.bank)) lacks(c.accounts);
  const yesterday = addDays(today, -1);
  const numbers = new Map(all.flatMap((c) => c.accounts).flatMap((a) => (a.iban && a.ledgerAccount ? [[a.iban.replace(/\s+/g, "").toUpperCase(), targetOf(a.ledgerAccount).account] as const] : [])));
  /** Which account of yours is on the other side. Someone else's number is not kept. */
  const named = (r: RawRow | null, number: string | null, know: Know): RawRow | null => {
    if (!r || !number) return r;
    const ours = numbers.get(number);
    if (ours) return ours === r.account ? r : { ...r, otherAccount: ours };
    return know.me.test(r.name) && !know.partner.test(r.name) ? { ...r, otherAccount: `…${number.slice(-4)}` } : r;
  };
  const report: SyncResult["connections"] = [];
  for (const c of conns) {
    const entry: SyncResult["connections"][number] = { bank: c.bank, ok: true, accounts: [] };
    report.push(entry);
    try {
      if (c.validUntil && Date.parse(c.validUntil) < Date.now()) throw new EbError("the bank consent has expired: connect the bank again", 401);
      for (const a of c.accounts) {
        const acc = { name: a.name, fetched: 0, new: 0, alreadyFromCsv: 0, balance: null as number | null };
        entry.accounts.push(acc);
        // The balance is saved as the end of a whole day, so it lines up with the rows (which have only a date):
        // a closing balance keeps its own day; a balance from today becomes yesterday's, less today's booked rows
        // and less today's payments still pending (the bank has taken them off; their rows come once booked).
        let bal: { amount: number; date: string; fromToday: boolean } | null = null;
        if (a.balanceAccount) {
          const b = pickBalance(await eb.balances(a.uid));
          if (b) {
            acc.balance = b.amount;
            await db.query("update bank_accounts set balance = $2, balance_at = now() where uid = $1", [a.uid, b.amount]);
            if (b.currency !== currencyOf(a.balanceAccount)) {
              // Skip only this balance: the account's rows and the bank's other accounts still sync.
              partial.add(a.balanceAccount);
              entry.ok = false;
              entry.error = `${a.name ?? "An account"} is in ${b.currency}, ${a.balanceAccount} is kept in ${currencyOf(a.balanceAccount)}: set its balance to "Don't use balance".`;
            } else bal = b.date && b.date < today ? { amount: b.amount, date: b.date, fromToday: false } : { amount: b.amount, date: yesterday, fromToday: true };
          }
        }
        const addBalance = (todayRows: number, pending = 0) => {
          if (!bal || !a.balanceAccount) return;
          const sum = balanceSums.get(a.balanceAccount) ?? { amount: 0, currency: currencyOf(a.balanceAccount), date: bal.date };
          sum.amount += bal.amount - (bal.fromToday ? todayRows + pending : 0);
          if (bal.date < sum.date) sum.date = bal.date;
          balanceSums.set(a.balanceAccount, sum);
        };
        if (!a.ledgerAccount) {
          addBalance(0);
          continue;
        }
        const target = targetOf(a.ledgerAccount as string);
        const into = target.account as Account;
        const pocketNote = target.pocketNote;
        // Pocket rows are told apart from the account's own rows by their note, in the CSV rows too.
        const pockets = defs.find((d) => d.name === into)?.pockets?.map((p) => `${into} ${p}`) ?? [];
        const l = await load(db);
        const bankNotes = bankNotesOf(l);
        const inScope = (t: Txn) => t.account === into && (pocketNote ? bankNotes(t.id).startsWith(pocketNote) : !pockets.some((n) => bankNotes(t.id).startsWith(n)));
        const have = l.rows.filter(inScope);
        let from = a.syncedUntil ? addDays(a.syncedUntil, -5) : null;
        if (!from) {
          // First sync: start on the last day tally already has for this account (else 90 days back).
          from = have.map((t) => t.date).sort().at(-1) ?? addDays(today, -89);
          // Banks usually give 90 days of history to a background request.
          if (from < addDays(today, -89)) from = addDays(today, -89);
        }
        const txns = await eb.transactions(a.uid, from);
        acc.fetched = txns.length;
        const mine = (await Promise.all(txns.map(async (t) => named(await toRawRow(t, into), otherSide(t), knowFrom(l.things))))).filter((r): r is RawRow => !!r);
        if (pocketNote) for (const r of mine) r.notes = pocketNote;
        addBalance(mine.filter((r) => r.date >= today).reduce((t, r) => t + r.amount, 0), pendingSum(txns, today));
        const facts = new Map(l.core.facts.map((x) => [x.id, x]));
        const since = addDays(from, -3);
        const csvRows = have
          .filter((t) => t.date >= since && (t.origAmount ?? t.amountHome) != null && !(facts.get(t.id)?.externalId ?? "").startsWith("eb|"))
          .map((t) => ({ date: t.date, amount: (t.origAmount ?? t.amountHome)!, currency: t.origCurrency ?? facts.get(t.id)?.currency, importId: facts.get(t.id)?.externalId ?? null }));
        const fresh = withoutCsvDuplicates(mine, csvRows);
        acc.alreadyFromCsv = mine.length - fresh.length;
        acc.new = fresh.length;
        rows.push(...fresh);
        reached.push({ uid: a.uid, from });
      }
      // A problem with one account (entry.error) is kept too, so the app shows it.
      await db.query("update bank_connections set last_sync_at = now(), last_error = $2 where id::text = $1", [c.id, entry.error ?? null]);
    } catch (e) {
      lacks(c.accounts);
      entry.ok = false;
      entry.error = (e as Error).message;
      const expired = e instanceof EbError && (e.status === 401 || e.status === 403);
      await db.query("update bank_connections set last_error = $2, status = case when $3 then 'expired' else status end where id::text = $1", [c.id, entry.error, expired]);
    }
  }
  const imported = rows.length ? await importRows(rows) : { created: 0 };
  // Only now are the rows safe: an import that fails (or saves only part) leaves the dates where they were, so the
  // next sync asks the bank for the same days again. Rows that were saved are known by their id and skipped.
  const lost = (imported as { errors?: string[] } | null)?.errors ?? [];
  if (lost.length) throw new Error(`Some bank lines were not saved, and will be fetched again: ${lost[0]}`);
  // `unread` lines fail the same way every time, so they don't hold the dates back; ingestRows made an alert of each.
  for (const r of reached)
    await db.query("update bank_accounts set synced_from = coalesce(synced_from, $2::date), synced_until = $3 where uid = $1", [r.uid, r.from, today]);
  const found: StatementBalance[] = [...balanceSums].filter(([account]) => !partial.has(account)).map(([account, b]) => ({ account, date: b.date, balance: Math.round(b.amount * 100) / 100, currency: b.currency }));
  const balances = found.length ? await saveBalances(found).catch((e) => ({ error: (e as Error).message })) : [];
  return { connections: report, imported, balances };
}
