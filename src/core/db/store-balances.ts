/** Accounts and balance checks. */
import { accountData, rowBalanceNames, type AccountDef } from "../accounts";
import { fetchRates, makeSnapshot, oldestBase, summarize, type BalanceRow, type Snapshot, type StatementBalance } from "../balances";
import { accountsFrom } from "../know";
import type { Db } from "./client";
import { judge, load, thingInsert, thingsOf, write } from "./core";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function balanceStore(db: Db, f?: typeof fetch) {
  async function listSnapshots(): Promise<Snapshot[]> {
    return [...(await load(db)).snapshots].sort((a, b) => a.date.localeCompare(b.date) || a.created.localeCompare(b.created));
  }

  /** Your accounts (account things). A new user has none until they add some. */
  async function listAccounts(): Promise<AccountDef[]> {
    return accountsFrom((await load(db)).things);
  }

  /** Adds an account, or changes the one with the same name (its place in the list stays). */
  async function saveAccount(a: AccountDef): Promise<AccountDef> {
    const things = thingsOf(await load(db), "account");
    const cur = things.find((t) => t.name === a.name);
    const sort = cur?.data.sort ?? Math.max(0, ...things.map((t) => Number(t.data.sort ?? 0))) + 1;
    await write(db, [thingInsert({ type: "account", key: a.name, name: a.name, data: accountData(a, sort) })]);
    return (await listAccounts()).find((x) => x.name === a.name)!;
  }

  async function listBalanceRows(from: string): Promise<BalanceRow[]> {
    const l = await load(db);
    const names = new Set(rowBalanceNames(await listAccounts()));
    const facts = new Map(l.core.facts.map((x) => [x.id, x]));
    return l.rows
      .filter((t) => t.date > from && t.account && names.has(t.account))
      .map((t) => {
        const x = facts.get(t.id)!;
        return { date: t.date, account: t.account!, name: t.name, amount: t.origAmount ?? t.amountEur ?? 0, currency: t.origCurrency ?? "EUR", fee: Number(x.data.fee ?? 0), importId: x.externalId ?? "", kind: t.kind, to: t.to ?? null, notes: t.notes, amountEur: t.amountEur };
      }) as BalanceRow[];
  }

  const snapData = (s: { expected: number | null; gap: number | null; note?: string }) =>
    JSON.stringify(Object.fromEntries(Object.entries({ expected: s.expected, gap: s.gap, note: s.note || null }).filter(([, v]) => v != null)));

  async function createSnapshot(s: Omit<Snapshot, "id" | "created">): Promise<Snapshot> {
    const id = crypto.randomUUID();
    await write(db, [
      { text: "insert into facts (id, type, source, account, date, amount, currency, data) values ($1, 'balance', $2, $3, $4, $5, $6, $7::jsonb)", params: [id, s.source, s.account, s.date, s.balance, s.currency, snapData(s)] },
    ]);
    return (await load(db)).snapshots.find((x) => x.id === id)!;
  }

  return {
    listAccounts,
    saveAccount,
    async loadBalances(today: string, fx?: typeof fetch) {
      const snaps = await listSnapshots();
      const from = oldestBase(snaps);
      const [rows, rates, defs] = await Promise.all([from ? listBalanceRows(from) : Promise.resolve([]), fetchRates(fx ?? f), listAccounts()]);
      return { snaps, rows, summary: summarize(snaps, rows, rates.rates, rates.date, today, defs) };
    },
    createSnapshot,
    async archiveSnapshot(id: string, archived: boolean): Promise<Snapshot> {
      const l = await load(db);
      if (!UUID.test(id) || !l.core.facts.some((x) => x.id === id && x.type === "balance")) throw new Error("that is not a balance snapshot");
      await write(db, [judge({ id, field: "ignore", value: archived ? true : null, by: "you" })]);
      const fact = (await load(db)).core.facts.find((x) => x.id === id)!;
      return { id, account: fact.account as Snapshot["account"], date: fact.date, balance: fact.amount ?? 0, currency: fact.currency, source: fact.source as Snapshot["source"], expected: fact.data.expected ?? null, gap: fact.data.gap ?? null, note: fact.data.note ?? "", created: fact.created };
    },
    async saveStatementBalances(found: StatementBalance[], dryRun = false) {
      if (!found.length) return [];
      const snaps = await listSnapshots();
      const from = oldestBase(snaps, found.map((x) => x.date).sort().at(-1));
      const rows = from ? await listBalanceRows(from) : [];
      const defs = await listAccounts();
      const out: (Omit<Snapshot, "id" | "created"> & { saved: boolean })[] = [];
      for (const x of found) {
        const dup = snaps.find((s) => s.account === x.account && s.date === x.date && s.source === "Statement");
        const snap = makeSnapshot(dup ? snaps.filter((s) => s !== dup) : snaps, rows, { ...x, note: "Closing balance from the imported statement" }, "Statement", defs);
        // Same day again: a different number is the later (fuller) one, e.g. the bank's end of day after a midday balance.
        const changedBalance = !!dup && Math.abs(dup.balance - x.balance) >= 0.005;
        if (!dryRun && !dup) snaps.push(await createSnapshot(snap));
        else if (!dryRun && changedBalance) {
          await write(db, [{ text: "update facts set amount = $2, data = $3::jsonb, updated_at = now() where id = $1", params: [dup!.id, snap.balance, snapData({ ...snap, note: dup!.note })] }]);
          Object.assign(dup!, { balance: snap.balance, expected: snap.expected, gap: snap.gap });
        }
        out.push({ ...snap, saved: !dryRun && (!dup || changedBalance) });
      }
      return out;
    },

    /** Balance checks and the rows that move balances from `from` on (for the net worth curve). */
    async balanceHistory(from: string) {
      const snaps = await listSnapshots();
      const base = oldestBase(snaps);
      const start = base && base < from ? base : from;
      return { snaps, rows: await listBalanceRows(start) };
    },
  };
}
