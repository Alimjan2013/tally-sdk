/** Accounts and balance checks. */
import { homeCurrency } from "../currency";
import { accountData, accountWith, rowBalanceNames, type AccountDef, type AccountInput } from "../accounts";
import { fetchRates, makeSnapshot, oldestBase, summarize, type BalanceRow, type Snapshot, type StatementBalance } from "../balances";
import { accountsFrom, knowFrom } from "../know";
import { bankText } from "../report";
import { namedSavings } from "../rule-engine";
import type { Ledger } from "../view";
import { bankNotesOf, judge, thingInsert } from "../view";
import { UUID } from "../util";

/** What an account held at the end of a day. Only the account and the balance are needed. */
export interface BalanceReading extends Partial<Omit<Snapshot, "id" | "created">> {
  account: Snapshot["account"];
  balance: number;
}

export function balanceOps(io: Ledger, o: { fetch?: typeof fetch; today: () => Promise<string>; unknownAccounts?: "throw" | "keep" }) {
  async function listSnapshots(): Promise<Snapshot[]> {
    return [...(await io.load()).snapshots].sort((a, b) => a.date.localeCompare(b.date) || a.created.localeCompare(b.created));
  }

  /** Your accounts (account things). A new user has none until they add some. */
  async function listAccounts(): Promise<AccountDef[]> {
    return accountsFrom((await io.load()).things);
  }

  /** Adds an account, or changes the one with the same name: what you leave out, and its place in the list, stay. A new one gets the defaults. */
  async function saveAccount(a: AccountInput): Promise<AccountDef> {
    const all = (await io.load()).things;
    const things = all.filter((t) => t.type === "account");
    const cur = things.find((t) => t.name === a.name);
    const sort = cur?.data.sort ?? Math.max(0, ...things.map((t) => Number(t.data.sort ?? 0))) + 1;
    await io.write([thingInsert({ type: "account", key: a.name, name: a.name, data: accountData(accountWith(a, cur, homeCurrency(all)), sort) })]);
    return (await listAccounts()).find((x) => x.name === a.name)!;
  }

  async function listBalanceRows(from: string): Promise<BalanceRow[]> {
    const l = await io.load();
    const names = new Set(rowBalanceNames(await listAccounts()));
    const facts = new Map(l.core.facts.map((x) => [x.id, x]));
    const bankNotes = bankNotesOf(l);
    const know = knowFrom(l.things);
    return l.rows
      .filter((t) => t.date > from && t.account && names.has(t.account))
      .map((t) => {
        const x = facts.get(t.id)!;
        return { date: t.date, account: t.account!, name: t.name, amount: x.data.origAmount ?? x.amount ?? t.amountHome ?? 0, currency: t.origCurrency ?? x.currency, fee: Number(x.data.fee ?? 0), importId: x.externalId ?? "", kind: t.kind, to: t.to ?? null, bankNotes: bankNotes(t.id), amountHome: t.amountHome, home: x.currency, names: namedSavings(bankText(t), know) };
      }) as BalanceRow[];
  }

  /** Today's rates, for money moved into an account in another currency. */
  const ratesFor = async (defs: AccountDef[]) => (await fetchRates(homeCurrency((await io.load()).things), defs, o.fetch)).rates;

  const snapData = (s: { expected: number | null; gap: number | null; note?: string }) =>
    Object.fromEntries(Object.entries({ expected: s.expected, gap: s.gap, note: s.note || null }).filter(([, v]) => v != null));

  async function createSnapshot(s: Omit<Snapshot, "id" | "created">): Promise<Snapshot> {
    const id = crypto.randomUUID();
    await io.write([{ op: "addFact", fact: { id, type: "balance", source: s.source, account: s.account, date: s.date, amount: s.balance, currency: s.currency, data: snapData(s) } }]);
    return (await io.load()).snapshots.find((x) => x.id === id)!;
  }

  return {
    listAccounts,
    saveAccount,
    async loadBalances(day?: string, fx?: typeof fetch) {
      const today = day ?? (await o.today());
      const snaps = await listSnapshots();
      const from = oldestBase(snaps);
      const [rows, defs, l] = await Promise.all([from ? listBalanceRows(from) : Promise.resolve([]), listAccounts(), io.load()]);
      const rates = await fetchRates(homeCurrency(l.things), defs, fx ?? o.fetch);
      return { snaps, rows, summary: summarize(snaps, rows, rates.rates, rates.date, today, defs) };
    },
    /**
     * What an account really holds (read off the bank's app): from that day on its rows move the balance. What tally
     * expected and the gap to it are worked out unless given. An account whose balance wasn't followed is from now on.
     */
    async addSnapshot(r: BalanceReading): Promise<Snapshot> {
      const date = r.date ?? (await o.today());
      if (!Number.isFinite(r.balance)) throw new Error("balance must be a number.");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("date must be YYYY-MM-DD.");
      const defs = await listAccounts();
      const def = defs.find((a) => a.name === r.account);
      if (!def && o.unknownAccounts !== "keep") throw new Error(`Unknown account "${r.account}": tell tally about it first (tell({ accounts }))`);
      if (def && !def.balance) await saveAccount({ name: def.name, balance: true, source: def.source ?? "manual" });
      const worked = async () => {
        const snaps = await listSnapshots();
        const from = oldestBase(snaps, date);
        return makeSnapshot(snaps, from ? await listBalanceRows(from) : [], { account: r.account, date, balance: r.balance, note: "" }, "Manual", defs, await ratesFor(defs));
      };
      const base = r.expected === undefined || r.gap === undefined ? await worked() : { currency: def?.currency ?? "EUR", source: "Manual" as const, expected: null, gap: null };
      return createSnapshot({ note: "", ...base, ...Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined)), account: r.account, date, balance: r.balance });
    },
    async archiveSnapshot(id: string, archived: boolean): Promise<Snapshot> {
      const l = await io.load();
      if (!UUID.test(id) || !l.core.facts.some((x) => x.id === id && x.type === "balance")) throw new Error("that is not a balance snapshot");
      await io.write([judge({ id, field: "ignore", value: archived ? true : null, by: "you" })]);
      const fact = (await io.load()).core.facts.find((x) => x.id === id)!;
      return { id, account: fact.account as Snapshot["account"], date: fact.date, balance: fact.amount ?? 0, currency: fact.currency, source: fact.source as Snapshot["source"], expected: fact.data.expected ?? null, gap: fact.data.gap ?? null, note: fact.data.note ?? "", created: fact.created };
    },
    async saveStatementBalances(found: StatementBalance[], dryRun = false) {
      if (!found.length) return [];
      const snaps = await listSnapshots();
      const from = oldestBase(snaps, found.map((x) => x.date).sort().at(-1));
      const rows = from ? await listBalanceRows(from) : [];
      const defs = await listAccounts();
      const rates = await ratesFor(defs);
      const out: (Omit<Snapshot, "id" | "created"> & { saved: boolean })[] = [];
      for (const x of found) {
        const dup = snaps.find((s) => s.account === x.account && s.date === x.date && s.source === "Statement");
        const snap = makeSnapshot(dup ? snaps.filter((s) => s !== dup) : snaps, rows, { ...x, note: "Closing balance from the imported statement" }, "Statement", defs, rates);
        // Same day again: a different number is the later (fuller) one, e.g. the bank's end of day after a midday balance.
        const changedBalance = !!dup && Math.abs(dup.balance - x.balance) >= 0.005;
        if (!dryRun && !dup) snaps.push(await createSnapshot(snap));
        else if (!dryRun && changedBalance) {
          await io.write([{ op: "setFact", id: dup!.id, set: { amount: snap.balance, data: snapData({ ...snap, note: dup!.note }) } }]);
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
