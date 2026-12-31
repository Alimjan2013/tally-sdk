/** Bank sync: what the connected banks have since last time, as rows for the same import a CSV statement goes through, and balance snapshots. */
import { targetOf } from "../core/accounts";
import type { BalanceKey, StatementBalance } from "../core/balances";
import { EbError, otherSide, pendingSum, pickBalance, toRawRow, type EbClient } from "../core/bank/enable-banking";
import { withoutCsvDuplicates } from "../core/dedupe";
import { knowFrom } from "../core/know";
import type { Txn } from "../core/report";
import type { Know } from "../core/rule-engine";
import type { Account, RawRow } from "../core/types";
import { addDays } from "../core/util";
import { bankNotesOf, viewOf } from "../core/view";
import { listConnections, saveBankBalance, syncedUntil, syncedWith, syncFailed, type BankAccountRow } from "../sqlite/bank";
import type { LedgerStore } from "../sqlite/ledger";

export interface SyncDeps {
  store: LedgerStore;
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
export async function syncBanks({ store, eb, importRows, saveBalances, today = new Date().toISOString().slice(0, 10) }: SyncDeps): Promise<SyncResult> {
  const { db } = store;
  const all = await listConnections(db);
  const conns = all.filter((c) => c.status === "active");
  const defs = await store.accounts.list();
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
            await saveBankBalance(db, a.uid, b.amount);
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
        const l = viewOf(await store.store.load());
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
      await syncedWith(db, c.id, entry.error ?? null);
    } catch (e) {
      lacks(c.accounts);
      entry.ok = false;
      entry.error = (e as Error).message;
      const expired = e instanceof EbError && (e.status === 401 || e.status === 403);
      await syncFailed(db, c.id, entry.error, expired);
    }
  }
  const imported = rows.length ? await importRows(rows) : { created: 0 };
  // Only now are the rows safe: an import that fails (or saves only part) leaves the dates where they were, so the
  // next sync asks the bank for the same days again. Rows that were saved are known by their id and skipped.
  const lost = (imported as { errors?: string[] } | null)?.errors ?? [];
  if (lost.length) throw new Error(`Some bank lines were not saved, and will be fetched again: ${lost[0]}`);
  // `unread` lines fail the same way every time, so they don't hold the dates back; ingestRows made an alert of each.
  for (const r of reached)
    await syncedUntil(db, r.uid, r.from, today);
  const found: StatementBalance[] = [...balanceSums].filter(([account]) => !partial.has(account)).map(([account, b]) => ({ account, date: b.date, balance: Math.round(b.amount * 100) / 100, currency: b.currency }));
  const balances = found.length ? await saveBalances(found).catch((e) => ({ error: (e as Error).message })) : [];
  return { connections: report, imported, balances };
}
