/**
 * Bank connections (Enable Banking) kept in Neon, and the sync that turns them into tally rows
 * and balance snapshots. The bank rows go through the same import as a CSV statement.
 */
import { addDays } from "../util";
import type { Db } from "../db/client";
import { load } from "../db/core";
import type { Txn } from "../report";
import type { Account, RawRow } from "../types";
import type { Fact } from "../project";
import { accountsFrom } from "../know";
import { balanceTargets, ledgerTargets, pocketTargets, targetOf, type AccountDef } from "../accounts";
import { type BalanceKey, type StatementBalance } from "../balances";
import { EbError, pickBalance, toRawRow, type EbAccount, type EbClient, type EbSession } from "./enable-banking";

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
/** Which of your balances a bank account can keep up to date. */
export const balanceTargetsFor = (defs: AccountDef[]): BalanceKey[] => balanceTargets(defs);
/** Your accounts (account things). */
export const accountsOf = async (db: Db): Promise<AccountDef[]> => accountsFrom((await load(db)).things);

// ---------- state: signed, so the callback knows the request came from tally ----------

const enc = new TextEncoder();
const hmacKey = (secret: string) => crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
const toB64u = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

export async function signState(secret: string, data: { aspsp: string; country: string; user?: string }, now = Date.now()): Promise<string> {
  const payload = toB64u(enc.encode(JSON.stringify({ ...data, t: now })));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(payload));
  return `${payload}.${toB64u(sig)}`;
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
  // An older session for the same bank is replaced: its account uids stop working.
  const old = await db.query<{ id: string; session_id: string }>(
    "select id::text, session_id from bank_connections where aspsp_name = $1 and aspsp_country = $2 and id <> $3 and status = 'active'",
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
  for (const o of old) {
    await db.query("update bank_connections set status = 'replaced' where id = $1", [o.id]);
    await db.query("delete from bank_accounts where connection_id = $1", [o.id]);
  }
  return { id: c.id, replaced: old.map((o) => o.session_id) };
}

export async function listConnections(db: Db): Promise<BankConnectionRow[]> {
  const cs = await db.query<any>(
    `select id::text, aspsp_name, aspsp_country, session_id, valid_until::text, status, last_sync_at::text, last_error
     from bank_connections where status <> 'replaced' order by created_at`,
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
  const balances = balanceTargetsFor(await accountsOf(db));
  if (balance !== null && !balances.includes(balance)) throw new Error(`balance account must be one of ${balances.join(", ")} or null`);
  const r = await db.query("update bank_accounts set ledger_account = $2, balance_account = $3 where uid = $1 returning uid", [uid, ledger, balance]);
  if (!r.length) throw new Error("no such bank account");
}

/** Forgets a connection (and asks the bank to end the consent). */
export async function removeConnection(db: Db, eb: EbClient | null, id: string) {
  const [c] = await db.query<{ session_id: string }>("select session_id from bank_connections where id::text = $1", [id]);
  if (!c) throw new Error("no such bank connection");
  if (eb) await eb.deleteSession(c.session_id).catch(() => {});
  await db.query("update bank_connections set status = 'revoked' where id::text = $1", [id]);
  await db.query("delete from bank_accounts where connection_id::text = $1", [id]);
}

// ---------- sync ----------


/**
 * Wise's own reference for a row ("BALANCE-6534897086", "TRANSFER-2510528534", "CARD-4134015312"):
 * the Wise CSV keeps it in the import id (wise|EUR|<ref>|DEBIT), the bank API in the entry id
 * (eb|Wise|<account>.<ref>). The API lists a transfer's fee as FEE-<ref>; the CSV folds it into the transfer.
 */
export function wiseRef(importId: string | null | undefined): string | null {
  if (!importId) return null;
  const ref = importId.startsWith("eb|Wise|") ? importId.slice(8).replace(/^[^.]*\./, "") : importId.startsWith("wise|") ? importId.split("|")[2] : null;
  return ref ? ref.replace(/^FEE-/, "") : null;
}

/**
 * Drops bank rows that are already in tally from a CSV or screenshot import: the same Wise reference,
 * or the same account and amount within 3 days (a statement may show the purchase day, the bank API the
 * booking day). Each statement row stands in for one bank row, the closest in date.
 */
export function withoutCsvDuplicates(rows: RawRow[], existing: { date: string; amount: number; importId?: string | null }[], days = 3): RawRow[] {
  const left = existing.map((e) => ({ ...e, used: false }));
  const refs = new Set(existing.map((e) => wiseRef(e.importId)).filter(Boolean));
  const dist = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86400_000;
  return rows.filter((r) => {
    const ref = wiseRef(r.importId);
    if (ref && refs.has(ref)) return false;
    let best: (typeof left)[number] | null = null;
    for (const e of left) {
      if (e.used || Math.abs(e.amount - r.amount) > 0.005 || dist(e.date, r.date) > days) continue;
      if (!best || dist(e.date, r.date) < dist(best.date, r.date)) best = e;
    }
    if (best) best.used = true;
    return !best;
  });
}

/**
 * The other direction: statement rows (a CSV, a screenshot) that the bank sync already brought in. Same test
 * as withoutCsvDuplicates, against the synced lines of the same account. Returns the import ids to skip, so
 * the preview can show them as already there and the import leaves them out.
 */
export function alreadySynced(rows: RawRow[], facts: Fact[], days = 3): Set<string> {
  const out = new Set<string>();
  const statement = rows.filter((r) => !r.importId.startsWith("eb|"));
  for (const account of new Set(statement.map((r) => r.account))) {
    const mine = statement.filter((r) => r.account === account);
    const dates = mine.map((r) => r.date).sort();
    const [from, to] = [addDays(dates[0], -days), addDays(dates.at(-1)!, days)];
    const synced = facts
      .filter((f) => f.type === "bank" && f.account === account && (f.externalId ?? "").startsWith("eb|") && f.date >= from && f.date <= to)
      .map((f) => ({ date: f.date, amount: (f.data.origAmount ?? f.amount) as number, importId: f.externalId }))
      .filter((e) => e.amount != null);
    const kept = new Set(withoutCsvDuplicates(mine, synced, days));
    for (const r of mine) if (!kept.has(r)) out.add(r.importId);
  }
  return out;
}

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
  const conns = (await listConnections(db)).filter((c) => c.status === "active");
  const defs = await accountsOf(db);
  const currencyOf = (key: BalanceKey) => defs.find((d) => d.name === key)?.currency ?? "EUR";
  const rows: RawRow[] = [];
  const balanceSums = new Map<BalanceKey, { amount: number; currency: string; date: string }>();
  const yesterday = addDays(today, -1);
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
        // a closing balance keeps its own day; a balance from today becomes yesterday's, less today's booked rows.
        let bal: { amount: number; date: string } | null = null;
        if (a.balanceAccount) {
          const b = pickBalance(await eb.balances(a.uid));
          if (b) {
            acc.balance = b.amount;
            await db.query("update bank_accounts set balance = $2, balance_at = now() where uid = $1", [a.uid, b.amount]);
            if (b.currency !== currencyOf(a.balanceAccount)) {
              // Skip only this balance: the account's rows and the bank's other accounts still sync.
              entry.ok = false;
              entry.error = `${a.name ?? "An account"} is in ${b.currency}, ${a.balanceAccount} is kept in ${currencyOf(a.balanceAccount)}: set its balance to "Don't use balance".`;
            } else bal = b.date && b.date < today ? { amount: b.amount, date: b.date } : { amount: b.amount, date: yesterday };
          }
        }
        const addBalance = (todayRows: number) => {
          if (!bal || !a.balanceAccount) return;
          const sum = balanceSums.get(a.balanceAccount) ?? { amount: 0, currency: currencyOf(a.balanceAccount), date: bal.date };
          sum.amount += bal.amount - (bal.date === yesterday ? todayRows : 0);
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
        const inScope = (t: Txn) => t.account === into && (pocketNote ? t.notes.startsWith(pocketNote) : !pockets.some((n) => t.notes.startsWith(n)));
        const have = (await load(db)).rows.filter(inScope);
        let from = a.syncedUntil ? addDays(a.syncedUntil, -5) : null;
        if (!from) {
          // First sync: start on the last day tally already has for this account (else 90 days back).
          from = have.map((t) => t.date).sort().at(-1) ?? addDays(today, -89);
          // Banks usually give 90 days of history to a background request.
          if (from < addDays(today, -89)) from = addDays(today, -89);
        }
        const txns = await eb.transactions(a.uid, from);
        acc.fetched = txns.length;
        const mine = (await Promise.all(txns.map((t) => toRawRow(t, into)))).filter((r): r is RawRow => !!r);
        if (pocketNote) for (const r of mine) r.notes = pocketNote;
        addBalance(mine.filter((r) => r.date >= today).reduce((t, r) => t + r.amount, 0));
        const facts = new Map((await load(db)).core.facts.map((x) => [x.id, x]));
        const since = addDays(from, -3);
        const csvRows = have
          .filter((t) => t.date >= since && (t.origAmount ?? t.amountEur) != null && !(facts.get(t.id)?.externalId ?? "").startsWith("eb|"))
          .map((t) => ({ date: t.date, amount: (t.origAmount ?? t.amountEur)!, importId: facts.get(t.id)?.externalId ?? null }));
        const fresh = withoutCsvDuplicates(mine, csvRows);
        acc.alreadyFromCsv = mine.length - fresh.length;
        acc.new = fresh.length;
        rows.push(...fresh);
        await db.query("update bank_accounts set synced_from = coalesce(synced_from, $2::date), synced_until = $3 where uid = $1", [a.uid, from, today]);
      }
      // A problem with one account (entry.error) is kept too, so the app shows it.
      await db.query("update bank_connections set last_sync_at = now(), last_error = $2 where id::text = $1", [c.id, entry.error ?? null]);
    } catch (e) {
      entry.ok = false;
      entry.error = (e as Error).message;
      const expired = e instanceof EbError && (e.status === 401 || e.status === 403);
      await db.query("update bank_connections set last_error = $2, status = case when $3 then 'expired' else status end where id::text = $1", [c.id, entry.error, expired]);
    }
  }
  const imported = rows.length ? await importRows(rows) : { created: 0 };
  const found: StatementBalance[] = [...balanceSums].map(([account, b]) => ({ account, date: b.date, balance: Math.round(b.amount * 100) / 100, currency: b.currency }));
  const balances = found.length ? await saveBalances(found).catch((e) => ({ error: (e as Error).message })) : [];
  return { connections: report, imported, balances };
}
