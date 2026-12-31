/** The banks one ledger is connected to (Enable Banking): the sessions, their accounts, where the lines go and how far each is read. */
import { balanceTargets, ledgerTargets, pocketTargets, type AccountDef } from "../core/accounts";
import type { BalanceKey } from "../core/balances";
import type { EbAccount, EbClient, EbSession } from "../core/bank/enable-banking";
import type { Account } from "../core/types";
import { now, type Db } from "./db";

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

/** Saves a new bank session and its accounts (with default mappings). `defs`: your accounts. */
export async function saveSession(db: Db, s: EbSession, validUntil: string | null, defs: AccountDef[]) {
  const [c] = await db.query<{ id: string }>(
    `insert into bank_connections (id, aspsp_name, aspsp_country, session_id, valid_until, created_at) values (?, ?, ?, ?, ?, ?)
     on conflict (session_id) do update set status = 'active', last_error = null returning id`,
    [crypto.randomUUID(), s.aspsp.name, s.aspsp.country, s.session_id, s.access?.valid_until ?? validUntil, now()],
  );
  const id = c!.id;
  // An older session for the same bank is replaced, one whose consent ended too: its account uids stop working.
  const old = await db.query<{ id: string; session_id: string }>(
    "select id, session_id from bank_connections where aspsp_name = ? and aspsp_country = ? and id <> ? and status in ('active', 'expired')",
    [s.aspsp.name, s.aspsp.country, id],
  );
  for (const a of s.accounts ?? []) {
    const d = defaultsFor(s.aspsp.name, a.currency, defs);
    const iban = a.account_id?.iban ?? a.account_id?.other?.identification ?? null;
    // Reconnecting keeps the account's settings and how far it was synced.
    const [prev] = iban
      ? await db.query(
          `select ledger_account, balance_account, synced_from, synced_until from bank_accounts a join bank_connections c on c.id = a.connection_id
           where a.iban = ? and c.aspsp_name = ? order by a.created_at desc, a.rowid desc limit 1`,
          [iban, s.aspsp.name],
        )
      : [];
    await db.query(
      `insert into bank_accounts (uid, connection_id, iban, name, currency, ledger_account, balance_account, synced_from, synced_until, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict (uid) do update set connection_id = excluded.connection_id, name = excluded.name, currency = excluded.currency`,
      [a.uid, id, iban, accountLabel(a), a.currency ?? null, prev ? prev.ledger_account : d.ledger, prev ? prev.balance_account : d.balance, prev?.synced_from ?? null, prev?.synced_until ?? null, now()],
    );
  }
  for (const o of old) await endConnection(db, o.id, "replaced");
  return { id, replaced: old.map((o) => o.session_id) };
}

/** The connections you have: not those replaced by a newer one, or unlinked. */
export async function listConnections(db: Db): Promise<BankConnectionRow[]> {
  const [cs, as] = await db.batch([
    { text: "select * from bank_connections where status not in ('replaced', 'revoked') order by created_at, rowid" },
    { text: "select * from bank_accounts order by created_at, uid" },
  ]);
  return cs!.map((c) => ({
    id: c.id,
    bank: c.aspsp_name,
    country: c.aspsp_country,
    sessionId: c.session_id,
    validUntil: c.valid_until,
    status: c.status,
    lastSyncAt: c.last_sync_at,
    lastError: c.last_error,
    accounts: as!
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

export async function setAccountTargets(db: Db, uid: string, ledger: string | null, balance: BalanceKey | null, defs: AccountDef[]) {
  const targets = ledgerTargetsFor(defs);
  if (ledger !== null && !targets.includes(ledger)) throw new Error(`ledger account must be one of ${targets.join(", ")} or null`);
  const balances = balanceTargets(defs);
  if (balance !== null && !balances.includes(balance)) throw new Error(`balance account must be one of ${balances.join(", ")} or null`);
  const r = await db.query("update bank_accounts set ledger_account = ?, balance_account = ? where uid = ? returning uid", [ledger, balance, uid]);
  if (!r.length) throw new Error("no such bank account");
}

/** Forgets a connection (and asks the bank to end the consent). */
export async function removeConnection(db: Db, eb: EbClient | null, id: string) {
  const [c] = await db.query<{ session_id: string }>("select session_id from bank_connections where id = ?", [id]);
  if (!c) throw new Error("no such bank connection");
  if (eb) await eb.deleteSession(c.session_id).catch(() => {});
  await endConnection(db, id, "revoked");
}

/** A connection that no longer syncs: its accounts go, and so do its notices in the Inbox. */
const endConnection = (db: Db, id: string, status: "replaced" | "revoked") =>
  db.batch([
    { text: "update bank_connections set status = ? where id = ?", params: [status, id] },
    { text: "delete from bank_accounts where connection_id = ?", params: [id] },
    { text: "update alerts set status = 'resolved', resolved_at = ? where status = 'open' and kind in ('job_failed', 'bank_expiring') and (ref = ? or ref like ? || '|%')", params: [now(), id, id] },
  ]);

// ---------- what a sync writes down ----------

export const saveBankBalance = (db: Db, uid: string, balance: number) => db.query("update bank_accounts set balance = ?, balance_at = ? where uid = ?", [balance, now(), uid]);
export const syncedWith = (db: Db, id: string, error: string | null) => db.query("update bank_connections set last_sync_at = ?, last_error = ? where id = ?", [now(), error, id]);
/** `expired`: the bank says the consent is over. */
export const syncFailed = (db: Db, id: string, error: string, expired: boolean) => db.query("update bank_connections set last_error = ?, status = case when ? then 'expired' else status end where id = ?", [error, expired ? 1 : 0, id]);
export const syncedUntil = (db: Db, uid: string, from: string, until: string) => db.query("update bank_accounts set synced_from = coalesce(synced_from, ?), synced_until = ? where uid = ?", [from, until, uid]);
