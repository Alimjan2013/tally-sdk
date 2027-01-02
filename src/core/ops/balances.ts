/** Accounts and balance checks. */
import { homeCurrency } from "../currency";
import { acc, accountData, accountWith, rowBalanceNames, type AccountDef, type AccountInput } from "../accounts";
import { arrivals, fetchRates, makeSnapshot, oldestBase, summarize, type BalanceRow, type Snapshot, type StatementBalance } from "../balances";
import { gapsOf } from "../gaps";
import { accountsFrom, knowFrom } from "../know";
import { loanProgress, LOANS, loansOf, validateLoans, type Loan } from "../loans";
import { creditLines, LENDER, withLenders, type CreditLine, type LenderSaid } from "../places/credit";
import { bankText, isMove, type Txn } from "../report";
import { namedSavings } from "../rule-engine";
import type { Ledger } from "../view";
import { bankNotesOf, judge, thingInsert } from "../view";
import { addDays, fromCents, r2, UUID } from "../util";

/** What an account held at the end of a day. Only the account and the balance are needed. */
export interface BalanceReading extends Partial<Omit<Snapshot, "id" | "created">> {
  account: Snapshot["account"];
  balance: number;
}

export function balanceOps(io: Ledger, o: { fetch?: typeof fetch; today: () => Promise<string>; unknownAccounts?: "throw" | "keep"; spend: (r: { account: string; date: string; amount: number; currency: string; name: string; category: string }) => Promise<string> }) {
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

  /** The lines that change what you owe, each with its bank where that is known or likely. */
  async function owing(): Promise<CreditLine[]> {
    const l = await io.load();
    const owed = (await listAccounts()).filter((a) => a.kind === "owed" && a.balance && l.snapshots.some((s) => s.account === a.name)).map((a) => a.name);
    // An account that waits to be started counts nowhere.
    const waiting = new Set(accountsFrom(l.things).filter((a) => a.countsFrom === null).map((a) => a.name));
    return withLenders(creditLines(l, l.rows.filter((t) => !t.account || !waiting.has(t.account)), homeCurrency(l.things)), owed, l.snapshots);
  }

  async function listBalanceRows(from: string): Promise<BalanceRow[]> {
    const l = await io.load();
    const names = new Set(rowBalanceNames(await listAccounts()));
    const facts = new Map(l.core.facts.map((x) => [x.id, x]));
    const bankNotes = bankNotesOf(l);
    const know = knowFrom(l.things);
    const accountNames = new Set(accountsFrom(l.things).map((a) => a.name));
    const dayOf = new Map(l.rows.map((t) => [t.id, t.date]));
    const otherDay = new Map<string, string>();
    for (const t of l.rows) {
      const other = l.current("fact", t.id, "transfer")?.value;
      if (other && dayOf.has(other)) otherDay.set(t.id, dayOf.get(other)!).set(other, t.date);
    }
    /** A transfer to yourself whose other side isn't here: to which account, when the bank said so. */
    const open = (t: Txn): BalanceRow["open"] => {
      if (!isMove(t) || t.to || t.matched) return undefined;
      if (t.otherAccount && accountNames.has(t.otherAccount)) return t.otherAccount;
      return know.me.test(bankText(t)) || undefined;
    };
    const owes = new Map((await owing()).map((x) => [x.id, x]));
    // What arrived just after `from` may have left just before it.
    const rows = l.rows
      .filter((t) => t.date > addDays(from, -7) && t.account && (names.has(t.account) || owes.has(t.id)))
      .map((t) => {
        const x = facts.get(t.id)!;
        const o = owes.get(t.id);
        return { date: t.date, account: t.account!, name: t.name, amount: x.data.origAmount ?? x.amount ?? t.amountHome ?? 0, currency: t.origCurrency ?? x.currency, fee: Number(x.data.fee ?? 0), importId: x.externalId ?? "", kind: t.kind, to: t.to ?? null, bankNotes: bankNotes(t.id), amountHome: t.amountHome, home: x.currency, names: namedSavings(bankText(t), know), open: open(t), otherDay: otherDay.get(t.id), ...(o ? { owes: { to: o.lender, amount: fromCents(o.cents), moved: o.moved } } : {}) };
      }) as BalanceRow[];
    return arrivals(rows, accountsFrom(l.things)).filter((r) => r.date > from);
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

  /**
   * What an account really holds (read off the bank's app): from that day on its rows move the balance. What tally
   * expected and the gap to it are worked out unless given. An account whose balance wasn't followed is from now on.
   */
  async function addSnapshot(r: BalanceReading): Promise<Snapshot> {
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
  }

  /** What nobody has given a number for, and the repayments whose bank is a guess. */
  async function notYet(snaps: Snapshot[], defs: AccountDef[]) {
    const l = await io.load();
    const has = (name: string) => snaps.some((s) => s.account === name);
    const lines = await owing();
    const banks = new Map(lines.flatMap((x) => (x.lender ? [[x.lender, x.currency] as const] : [])));
    for (const a of defs) if (a.kind === "owed") banks.set(a.name, a.currency);
    const names = new Map(l.rows.map((t) => [t.id, t.name]));
    const first = defs.filter((a) => a.kind === "owed").flatMap((a) => snaps.filter((s) => s.account === a.name).map((s) => s.date)).sort()[0];
    const since = (bank: string | null) => (bank ? snaps.filter((s) => s.account === bank).map((s) => s.date).sort().at(-1) : first) ?? "9999";
    return {
      unknown: [
        ...defs.filter((a) => a.ledger && a.kind !== "owed" && a.countsFrom && !has(a.name)).map((a) => ({ name: a.name, currency: a.currency, owed: false })),
        ...[...banks].filter(([b]) => !has(b)).map(([name, currency]) => ({ name, currency, owed: true })),
      ],
      unnamed: lines
        .filter((x) => x.moved && x.cents < 0 && (x.said || x.guess) && x.date > since(x.lender))
        .map((x) => ({ id: x.id, date: x.date, name: names.get(x.id)!, amount: fromCents(x.cents), currency: x.currency, to: x.lender, said: !!x.said }))
        .sort((a, b) => b.date.localeCompare(a.date)),
    };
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
      const summary = summarize(snaps, rows, rates.rates, rates.date, today, defs, await notYet(snaps, defs));
      // What each balance was off by was saved with it: lines that came later, or the other side of a transfer, may explain it now.
      const gaps = gapsOf(snaps, rows, defs, rates.rates);
      const now = (s: Snapshot): Snapshot => (gaps.has(s.id) ? { ...s, expected: gaps.get(s.id)!.expected, gap: gaps.get(s.id)!.gap } : s);
      for (const a of summary.accounts) Object.assign(a, { last: a.last && now(a.last), history: a.history.map(now) });
      return { snaps, rows, summary: { ...summary, loans: loanProgress(loansOf(l.things), summary.accounts, today) } };
    },
    /** Your loans with set payments, all of them: one left out is gone. `summary().summary.loans` says how far each is. */
    async saveLoans(list: Loan[]): Promise<Loan[]> {
      const value = validateLoans(list);
      if (typeof value === "string") throw new Error(value);
      const has = new Set((await listAccounts()).filter((a) => a.balance && a.kind !== "owed").map((a) => a.name));
      const wrong = value.flatMap((x) => x.savedIn).find((s) => !has.has(s.account));
      if (wrong) throw new Error(`"${wrong.account}" is no account of yours with a balance.`);
      await io.write([thingInsert({ type: "setting", key: LOANS, name: "Loans", data: { value } })]);
      return value;
    },
    /**
     * What you still owe a bank in all: its cards with the instalments that aren't on a bill yet, and its loans. From
     * then on what you buy and pay back moves it. `missed`: when you owe more than tally expected, books the difference
     * as spent (interest, or things no bill showed), as a payment of its own with this name and category.
     */
    async owe(r: { bank: string; owed: number; currency?: string; date?: string; missed?: { name: string; category: string } }): Promise<{ snapshot: Snapshot; missed: string | null }> {
      const bank = r.bank.trim();
      if (!bank || bank.length > 60) throw new Error("bank must be 1 to 60 characters.");
      if (!Number.isFinite(r.owed)) throw new Error("owed must be a number.");
      const defs = await listAccounts();
      const cur = defs.find((a) => a.name === bank);
      if (cur && cur.kind !== "owed") throw new Error(`"${bank}" is an account of yours, not a bank you owe.`);
      if (!cur) {
        const currency = r.currency ?? (await owing()).find((x) => x.lender === bank)?.currency ?? homeCurrency((await io.load()).things);
        await saveAccount(acc({ name: bank, currency, kind: "owed", balance: true, source: "manual" }));
      }
      const snapshot = await addSnapshot({ account: bank, balance: -r.owed || 0, date: r.date });
      const more = -(snapshot.gap ?? 0);
      if (!r.missed || more < 0.005) return { snapshot, missed: null };
      return { snapshot, missed: await o.spend({ account: bank, date: snapshot.date, amount: -r2(more), currency: snapshot.currency, ...r.missed }) };
    },
    /** Says which bank these repayments paid; null: none, it was a transfer. `batch` undoes it. */
    async paidTo(ids: string[], bank: string | null): Promise<{ batch: string }> {
      const l = await io.load();
      const known = new Set(l.rows.map((t) => t.id));
      if (!ids.length || ids.some((id) => !known.has(id))) throw new Error("No such payment.");
      if (bank !== null && !(await listAccounts()).some((a) => a.name === bank && a.kind === "owed")) throw new Error(`Say first what you owe ${bank}.`);
      const batch = crypto.randomUUID();
      await io.write(ids.map((id) => judge({ id, field: LENDER, value: { bank } satisfies LenderSaid, by: "you", batch })));
      return { batch };
    },
    addSnapshot,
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
