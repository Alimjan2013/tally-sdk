/**
 * `createTally`: the object a script, an agent or your own UI holds. It is a thin loop over a store:
 * load the core, let a step decide, apply its changes. No database of its own and no UI; give it
 * `memoryStore()` for a script or `postgresStore(db)` to keep the data.
 *
 *   const tally = createTally({ store: memoryStore() });
 *   await tally.tell({ accounts: [{ name: "Main card" }], categoryRules: [{ pattern: "grocer", category: "Groceries" }] });
 *   await tally.import(csv(text, { account: "Main card", date: "Date", amount: "Amount", text: "Description" }));
 *   await tally.run();
 *   console.log(await tally.report("2026-11"));
 */
import { countedRows } from "./places/counted";
import { accountData, accountWith, type AccountInput } from "./accounts";
import { accountsFrom } from "./know";
import { accountFor, answerChanges, billQuestions, coveredChanges, openAccount, openedRules, previewStart, startChanges, stopChanges } from "./start-account";
import { CURRENCY_CODE, homeCurrency } from "./currency";
import { isTimeZone } from "./time-zone";
import type { Core, Maker } from "./project";
import { buildReport, categoryTags, type CategoryAnswer, type MonthReport, type Report, type Txn } from "./report";
import { checkPattern, checkRule, type Rule } from "./rule-engine";
import { stepContext, type StepContext } from "./steps/context";
import { importStep, lineProblem, type ImportRow } from "./steps/import";
import { runPipeline, runStep, type StepName } from "./pipeline";
import { undoOf } from "./undo";
import { jointOps } from "./joint";
import { jointSplit } from "./places/joint-split";
import { viewOf, type Ledger, type Loaded } from "./view";
import { rowOps } from "./ops/rows";
import { receiptOps } from "./ops/receipts";
import { balanceOps } from "./ops/balances";
import { settingsOps } from "./ops/settings";
import { placeOps } from "./ops/places";
import { debtOps } from "./ops/debts";
import { decisionOps } from "./ops/decisions";
import { historyOps } from "./ops/history";
import { privateNames, withPeople } from "./everyone";
import { createPerson, listPeople, mergePeople, splitPerson, updatePerson, type Person, type PersonInput } from "./people";
import { createTrip, deleteTrip, listTrips, tagRows, updateTrip, type TripInput } from "./trips";
import { balances, type Debt } from "./debts";
import { summarizeSubscriptions } from "./subscriptions";
import type { Asker } from "./steps/model";
import type { Change, NewThing, Store } from "./store";

/**
 * What you tell tally about yourself. Accounts, categories and people are added or updated by name (never
 * removed). Each rule list you give replaces that whole list: a rule left out of a later `tell` stops
 * deciding. A list you leave out stays as it was.
 */
export interface Telling {
  /** Your home currency, an ISO 4217 code ("EUR", "SEK", "CNY", ...): every total is counted in it. Default "EUR". It can't change after your first import. */
  currency?: string;
  /** Where you live, as a time zone ("Europe/Paris"): a new day and month start at its midnight. Default UTC. */
  timeZone?: string;
  /** Your accounts. Only `name` is needed: the rest stays as you told it before, or starts as an everyday account of yours in your home currency. */
  accounts?: AccountInput[];
  /** Categories and what they mean: kept apart from everyday spending, counted as everyday, or an answer tally uses. */
  categories?: (string | { name: string; apart?: boolean; everyday?: boolean; fixed?: boolean; answer?: CategoryAnswer })[];
  /** People, and the names banks print for them. Relation "me" and "partner" are used by rules. */
  people?: { name: string; relation: string; aliases: string[] }[];
  /** Row rules, first match wins: what a new bank line is (see rule-engine.ts for `when` and `then`). */
  rules?: Rule[];
  /** Merchant text (a regular expression) to a category, used by a rule's "@merchant". */
  categoryRules?: { pattern: string; category: string }[];
  /** Text to a savings account, used by a rule's "@savings". */
  savingsRules?: { pattern: string; account: string }[];
}

function tellingChanges(t: Telling, { things, facts }: Core): Change[] {
  const put = (thing: NewThing): Change => ({ op: "putThing", thing });
  const lists = { row: t.rules, category: t.categoryRules, savings: t.savingsRules };
  const keep = new Set([...(t.rules ?? []).map((r) => r.id), ...(t.categoryRules ?? []).map((r) => `category:${r.pattern}`), ...(t.savingsRules ?? []).map((r) => `savings:${r.pattern}`)]);
  // A rule of a list given now, but not in it any more, is archived (kept for its history, deciding nothing). What an
  // account brought with it was never in your list.
  const opened = openedRules(things);
  const dropped: Change[] = things
    .filter((x) => x.type === "rule" && !x.archived && lists[x.data.list as keyof typeof lists] && !keep.has(x.key ?? "") && !opened.has(x.key ?? ""))
    .map((x) => ({ op: "setThing", id: x.id, set: { archived: true } }));
  for (const r of t.rules ?? []) checkRule(r);
  for (const r of t.categoryRules ?? []) checkPattern(r.pattern, `Category rule for ${r.category}`);
  for (const r of t.savingsRules ?? []) checkPattern(r.pattern, `Savings rule for ${r.account}`);
  if (t.currency !== undefined && !CURRENCY_CODE.test(t.currency)) throw new Error(`currency must be a three-letter code like "EUR" (got "${t.currency}")`);
  if (t.timeZone !== undefined && !isTimeZone(t.timeZone)) throw new Error(`timeZone must be a name like "Europe/Paris" (got "${t.timeZone}")`);
  const home = homeCurrency(things);
  if (t.currency && t.currency !== home && facts.some((f) => f.type === "bank"))
    throw new Error(`Your home currency is ${home} and lines are already counted in it, so it can't change to ${t.currency}.`);
  const accounts = things.filter((x) => x.type === "account");
  const lastSort = Math.max(0, ...accounts.map((x) => Number(x.data.sort ?? 0)));
  return [
    ...dropped,
    ...(t.currency ? [put({ type: "setting", key: "currency", name: "Home currency", data: { value: t.currency } })] : []),
    ...(t.timeZone ? [put({ type: "setting", key: "timeZone", name: "Time zone", data: { value: t.timeZone } })] : []),
    ...(t.accounts ?? []).map((a, i) => put({ type: "account", key: a.name, name: a.name, data: accountData(accountWith(a, accounts.find((x) => x.name === a.name), t.currency ?? home), accounts.find((x) => x.name === a.name)?.data.sort ?? lastSort + i + 1) })),
    ...(t.categories ?? []).map((c) => {
      const { name, ...data } = typeof c === "string" ? { name: c } : c;
      return put({ type: "category", key: name, name, data });
    }),
    ...(t.people ?? []).map((p) => put({ type: "person", key: `person:${p.name}`, name: p.name, data: { relation: p.relation, aliases: p.aliases } })),
    ...(t.rules ?? []).map((r, order) => put({ type: "rule", key: r.id, name: r.id, data: { list: "row", order, when: r.when, then: r.then, ...(r.why ? { why: r.why } : {}) } })),
    ...(t.categoryRules ?? []).map((r, order) => put({ type: "rule", key: `category:${r.pattern}`, name: r.pattern, data: { list: "category", order, ...r } })),
    ...(t.savingsRules ?? []).map((r, order) => put({ type: "rule", key: `savings:${r.pattern}`, name: r.pattern, data: { list: "savings", order, ...r } })),
  ];
}

export interface TallyOptions {
  store: Store;
  /** Today ("YYYY-MM-DD") and a maker of ids; pass fixed ones in tests. */
  today?: () => string;
  id?: () => string;
  /** A model for the model step (rows your rules and history leave open), e.g. aiAsker({ apiKey }). */
  ask?: Asker;
  /** For exchange rates (receipts in another currency). */
  fetch?: typeof fetch;
  /** "keep": import lines of accounts you haven't told tally about (the server, where accounts can come later). Default: throw. */
  unknownAccounts?: "throw" | "keep";
}

export function createTally(o: TallyOptions) {
  const { store } = o;
  const given = () => ({ today: o.today?.(), id: o.id });
  const ctx = async (): Promise<StepContext> => stepContext(given(), (await io.load()).things);
  // The projected core, worked out again only when the store hands back a different core (after a write).
  let seen: { core: Core; view: Loaded } | null = null;
  const io: Ledger = {
    async load() {
      const core = await store.load();
      if (seen?.core !== core) seen = { core, view: viewOf(core) };
      return seen.view;
    },
    write: async (changes) => void (changes.length && (await store.apply(changes))),
  };
  const rowsOps = rowOps(io);
  const settings = settingsOps(io);
  const receipt = receiptOps(io, o.fetch, rowsOps);
  const balance = balanceOps(io, { fetch: o.fetch, today: async () => (await ctx()).today, unknownAccounts: o.unknownAccounts,
    async spend({ category, ...row }) {
      const { id } = await addRow(row);
      await rowsOps.updateTxn(id, { kind: "Spend", category, needsReview: false });
      return id;
    },
  });
  const debt = debtOps(io);
  const decision = decisionOps(io, settings.listRules);

  async function importRows(rows: ImportRow[]) {
    const { core, things } = await io.load();
    const known = new Set(accountsFrom(things).map((a) => a.name));
    const unknown = [...new Set(rows.map((r) => r.account).filter((a) => !known.has(a)))];
    if (unknown.length && o.unknownAccounts !== "keep") throw new Error(`Unknown account ${unknown.map((a) => `"${a}"`).join(", ")}: tell tally about it first (tell({ accounts }))`);
    const errors: string[] = [];
    const unread: string[] = [];
    const good = rows.filter((r) => {
      const problem = lineProblem(r);
      if (problem) unread.push(`"${r.name}": ${problem}`);
      return !problem;
    });
    const { perRow, skipped } = importStep(core, good, stepContext(given(), things));
    const ids: string[] = [];
    for (let i = 0; i < perRow.length; i += 100) {
      const chunk = perRow.slice(i, i + 100);
      try {
        await io.write(chunk.flatMap((r) => r.changes));
        ids.push(...chunk.filter((r) => !r.known).map((r) => r.id));
      } catch (e) {
        const first = chunk[0]!.changes.find((c) => c.op === "addFact");
        errors.push(`${first?.fact.date ?? ""}…: ${(e as Error).message}`);
      }
    }
    return { created: ids.length, skipped, errors, unread, ids };
  }

  async function addRow({ importId, ...input }: { account: string; date: string; name: string; amount: number; currency?: string; notes?: string; bankType?: string; importId?: string }): Promise<Txn> {
    const name = String(input.name ?? "").trim();
    if (!name) throw new Error("Give the payment a name.");
    const { ids, errors, unread } = await importRows([{ currency: "", fee: 0, bankType: "", ...input, name, importId: importId ?? `hand|${crypto.randomUUID()}` }]);
    if (!ids[0]) throw new Error(errors[0] ?? unread[0] ?? "This payment is in tally already.");
    return (await rowsOps.getTxn(ids[0]))!;
  }

  return {
    store,

    /** The rows as decided: list (optionally a date range), one by id, change one or many; add one by hand; take some back. */
    rows: {
      list: rowsOps.rows, get: rowsOps.getTxn, update: rowsOps.updateTxn, updateMany: rowsOps.updateMany, alreadyHave: rowsOps.alreadyHave, remove: rowsOps.removeRows,
      /**
       * One payment no file has (cash), or none has yet: money out is negative. Nothing is decided yet, `run()` does that.
       * When the bank's own line comes later (same account and amount, within days), it takes this one's place. `importId`:
       * the id the line will have on a bill, when you know it.
       */
      add: addRow,
    },
    /** Categories: the ones you made and the ones rows use; what each means to you; rename or merge one everywhere. */
    categories: { list: rowsOps.categoryOptions, save: settings.saveCategory, rename: settings.renameCategory },
    /** Rules that decide new rows, the merchant rules ("items") under them, and the rule worth asking about after an answer (`offer` saves nothing). */
    rules: { list: settings.listRules, save: settings.saveRule, delete: settings.deleteRule, items: settings.listRuleItems, setItem: settings.setRuleItem, moveWord: settings.moveWord, offer: decision.offerRule, decline: settings.declineRule },
    /** Receipts, invoices and other documents attached to rows; `waiting` lists the ones with no row yet. */
    receipts: {
      save: receipt.saveReceipt,
      remove: receipt.removeReceipt,
      restore: receipt.restoreReceipt,
      link: receipt.linkReceipt,
      ofRow: receipt.rowReceipt,
      get: receipt.savedReceipt,
      waiting: receipt.waitingWithSuggestions,
      linkedItemIds: receipt.linkedItemIds,
      sameSaved: receipt.sameReceiptSaved,
      alike: receipt.savedAlike,
    },
    /** Your accounts (what each is, your share of it). */
    accounts: {
      list: balance.listAccounts,
      save: balance.saveAccount,
      /** Makes the account a wallet's bill brings, before its first import; its lines wait until `start`. Nothing when it is there already. */
      async open(name: string, currency: string) {
        const core = await store.load();
        const changes = openAccount(core, name, currency);
        if (changes.length) await store.apply(changes, core);
      },
      /** The name for the account a bill brings: `name`, or another when an account of yours with lines of its own has that one. */
      nameFor: async (name: string, currency: string) => accountFor(await store.load(), name, currency),
      /** What only you can say about a waiting account's lines before it counts: which of your categories each type on the bill is, what a red packet is. */
      questions: async (name: string) => billQuestions(await store.load(), name),
      /** Your answers, by question id: a category, or null to look at each line. They are kept as rules for later bills too; `run()` applies them. */
      async answer(name: string, answers: Record<string, string | null>) {
        const core = await store.load();
        await store.apply(answerChanges(core, name, answers), core);
      },
      /** After an import: the days that file covered, and which cards on it have lines of their own in tally. */
      async received(name: string, file: { source: string; from: string; to: string } | null, elsewhere: Record<string, boolean>) {
        const core = await store.load();
        await store.apply(coveredChanges(core, name, file, elsewhere), core);
      },
      /** What each month would become if this waiting account counted. Nothing is written. */
      previewStart: async (name: string) => previewStart(await store.load(), name),
      /** Counts a waiting account from the first day all its files cover; `stop` puts everything back. */
      async start(name: string) {
        const core = await store.load();
        if (billQuestions(core, name).length) throw new Error(`Say first what the lines of ${name} are: accounts.questions("${name}"), then accounts.answer.`);
        const plan = await previewStart(core, name);
        if (!plan) throw new Error(`${name} isn't waiting to be counted, or has no lines yet.`);
        await store.apply(startChanges(core, name, plan.from, crypto.randomUUID()), core);
        return plan;
      },
      async stop(name: string) {
        const core = await store.load();
        await store.apply(stopChanges(core, name), core);
      },
    },
    /** Account balances: today's summary, snapshots you or a statement gave, and the history. */
    balances: { summary: balance.loadBalances, addSnapshot: balance.addSnapshot, archiveSnapshot: balance.archiveSnapshot, fromStatement: balance.saveStatementBalances, history: balance.balanceHistory, owe: balance.owe, paidTo: balance.paidTo, saveLoans: balance.saveLoans },
    /** Everyone you share money with: who you told tally about and who the bank names. And the joint account split. */
    people: {
      list: () => listPeople(io),
      create: (input: PersonInput) => createPerson(io, input),
      update: (id: string, input: PersonInput) => updatePerson(io, id, input),
      /** Says two of them are one person; `split(id)` takes it back. */
      merge: (id: string, into: string) => mergePeople(io, id, into),
      split: (id: string) => splitPerson(io, id),
      /** Someone from `list()`, written down if only the bank named them until now. */
      get: async (id: string) => (await withPeople(io, [id])).people.find((p) => p.id === id) ?? null,
      /** Every name to keep out of what a model reads. */
      names: async () => privateNames(await io.load()),
      joint: async (months?: number) => jointSplit(await io.load(), months),
    },
    /**
     * Joint payments one of you put back: whose cost was it? `questions()` lists the open ones with the likeliest answer
     * (`by`); `answer(rowId, "me" | "partner" | "shared")` settles one and gives the `batch` to undo. Without an answer
     * a joint payment is shared.
     */
    joint: jointOps(io, async () => (await ctx()).today),
    /** Who owes whom: each person's balance, the entries, split a row, assign it to someone, add an entry by hand, write off what won't come back, take one back. */
    debts: {
      /** Each person's balance (> 0: they owe you) with their entries, biggest first. People with no entries are left out. */
      balances: async () => balances(await listPeople(io), await debt.listDebts()),
      list: debt.listDebts, split: debt.splitRow, splitOf: debt.splitOf, assign: debt.assignRow, add: debt.addManual, remove: debt.removeDebt,
      /** They won't pay (part of) it back: a deposit returned short, a part you let go. It becomes your cost on the row you paid it from. */
      writeOff: debt.writeOff,
    },
    /**
     * Money that is with other people. `list()` says who has it, what is behind it and the questions of last month's close
     * (one difference for each person); `answer(ids, …)` settles payments and gives the `batch` for `undo`.
     */
    places: placeOps(io, async () => (await ctx()).today),
    /** Trips: a name and dates over rows; split every cost of a trip at once. */
    trips: {
      list: (debts?: Debt[], people?: Person[]) => listTrips(io, debts, people),
      create: (input: TripInput) => createTrip(io, input),
      update: (id: string, input: TripInput) => updateTrip(io, id, input),
      delete: (id: string) => deleteTrip(io, id),
      tag: (tripId: string | null, ids: string[]) => tagRows(io, tripId, ids),
      split: debt.splitTrip,
    },
    /** Payments that come back every month, or once a year (`every`). */
    recurring: {
      list: decision.listRecurring,
      set: decision.setRecurring,
      /** What you say about a payment: it comes back every month or year ("active"), or it doesn't ("dismissed"); null forgets the answer. */
      setFor: decision.setRecurringFor,
      /** What they cost you: a month, a year, what comes next, prices that changed, and the ones gone quiet. Dismissed ones are left out. */
      async summary(day?: string) {
        const today = day ?? (await ctx()).today;
        const l = await io.load();
        return summarizeSubscriptions(await decision.listRecurring(), countedRows(l).filter((r) => r.date <= today), today, undefined, categoryTags(l.things));
      },
    },
    /** What tally decided on its own (recent, with undo) and what it suggests for rows still open. */
    decisions: { suggestions: decision.suggestionsFor, recent: decision.recentAuto, undo: decision.undoDecision },
    /** What was said about payments, by whom, why, and what it was before: one payment, or a month since a moment. */
    history: historyOps(io).list,

    /** What you told tally: people, rules, accounts, home currency, time zone. */
    know: settings.know,

    /** How you want your books kept, in your own words, for an AI that helps you: "trip costs go in Travel". */
    habits: { list: settings.habits, save: settings.saveHabits },

    /** The date it is where you live (`tell({ timeZone })`). */
    today: async () => (await ctx()).today,

    /** Tell tally about your accounts, categories, people and rules. */
    tell: async (t: Telling) => io.write(tellingChanges(t, (await io.load()).core)),

    /**
     * Bank lines in, as facts (nothing decided yet). Lines tally already has are left out. Every line's account
     * must be one you told tally about (unless `unknownAccounts: "keep"`). Saved 100 lines at a time: a chunk that fails is listed in `errors`
     * (try those again); a line left out because it has no import id, real date or amount is in `unread` (trying again won't help).
     * `ids` are the new rows: `rows.remove(ids)` takes the import back.
     */
    import: importRows,

    /**
     * Decide what nobody has decided yet: the whole pipeline (core/pipeline.ts; the model step asks a model only
     * with `ask`). Amounts are counted in your home currency: a line in another currency with no value in it can't
     * be counted, so it is marked for review (never left out silently) and counted in `noHomeValue`.
     * `changed` lists the rows this run decided something about (a receipt put on it counts), with the `batch` that
     * `undo` takes. What only waits for you is not in it: a suggestion, a rule's guess, a row marked for a look.
     */
    async run(only?: { steps?: readonly StepName[]; from?: string | null }) {
      const c = await ctx();
      // Every decision of this run gets its id here, so nobody else's is taken for ours.
      const ours = new Set<string>();
      const id = () => {
        const made = c.id();
        ours.add(made);
        return made;
      };
      const steps = await runPipeline(store, { ...c, id, ask: o.ask, fetch: o.fetch, ...only });
      const l = await io.load();
      const rows = new Set(l.rows.map((r) => r.id));
      const changed = new Map<string, { id: string; batch: string; step: Maker }>();
      for (const j of l.core.judgments) {
        if (!j.batch || !ours.has(j.batch) || j.subjectType !== "fact" || j.proposed || j.undone) continue;
        // A receipt's link is said about the receipt; the row is its value.
        const row = j.field === "entry" ? j.value : j.subjectId;
        if (rows.has(row)) changed.set(`${row} ${j.batch}`, { id: row, batch: j.batch, step: j.by });
      }
      return { ...steps, changed: [...changed.values()], noHomeValue: l.rows.filter((r) => r.amountHome === null && r.needsReview).length };
    },

    /** One pipeline step now; with dryRun its changes are worked out and reported, not applied. */
    step: <N extends StepName>(name: N, only: { from?: string | null } = {}, dryRun = false) => runStep(store, name, { ...given(), ask: o.ask, fetch: o.fetch, ...only }, dryRun),

    /** Your money by month: income, spending after shares and paybacks, saving. One month when given ("YYYY-MM"); undefined when it has no rows. */
    async report<M extends string | undefined = undefined>(month?: M): Promise<M extends string ? MonthReport | undefined : Report> {
      if (month !== undefined && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error(`report: "${month}" is not a month ("YYYY-MM").`);
      const l = await io.load();
      const { things } = l;
      const report = buildReport(countedRows(l), { tags: categoryTags(things), accounts: accountsFrom(things) });
      return (month ? report.months.find((m) => m.month === month) : report) as M extends string ? MonthReport | undefined : Report;
    },

    /** Take back a decision (every judgment in its batch), or several at once; what was decided before speaks again. */
    undo: async (batch: string | readonly string[]) => io.write(undoOf(await io.load(), typeof batch === "string" ? [batch] : batch)),
  };
}

export type Tally = ReturnType<typeof createTally>;
