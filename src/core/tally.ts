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
import { acc, accountData, type AccountDef } from "./accounts";
import { accountsFrom } from "./know";
import { currentOf, project, type Core, type Thing } from "./project";
import { buildReport, categoryTags, type CategoryAnswer, type MonthReport, type Report, type Txn } from "./report";
import type { Rule } from "./rule-engine";
import { stepContext, type StepContext } from "./steps/context";
import { importStep, type ImportRow } from "./steps/import";
import { runPipeline, type StepName } from "./pipeline";
import type { Asker } from "./steps/model";
import type { Change, NewThing, Store } from "./store";

/**
 * What you tell tally about yourself. Accounts, categories and people are added or updated by name (never
 * removed). Each rule list you give replaces that whole list: a rule left out of a later `tell` stops
 * deciding. A list you leave out stays as it was.
 */
export interface Telling {
  /** Your accounts. Only `name` is needed; the rest defaults to an everyday account of yours in EUR. */
  accounts?: (Partial<AccountDef> & Pick<AccountDef, "name">)[];
  /** Categories and what they mean: kept apart from everyday spending, counted as everyday, or an answer tally uses. */
  categories?: (string | { name: string; apart?: boolean; everyday?: boolean; answer?: CategoryAnswer })[];
  /** People, and the names banks print for them. Relation "me" and "partner" are used by rules. */
  people?: { name: string; relation: string; aliases: string[] }[];
  /** Row rules, first match wins: what a new bank line is (see rule-engine.ts for `when` and `then`). */
  rules?: Rule[];
  /** Merchant text (a regular expression) to a category, used by a rule's "@merchant". */
  categoryRules?: { pattern: string; category: string }[];
  /** Text to a savings account, used by a rule's "@savings". */
  savingsRules?: { pattern: string; account: string }[];
}

function tellingChanges(t: Telling, things: Thing[]): Change[] {
  const put = (thing: NewThing): Change => ({ op: "putThing", thing });
  const lists = { row: t.rules, category: t.categoryRules, savings: t.savingsRules };
  const keep = new Set([...(t.rules ?? []).map((r) => r.id), ...(t.categoryRules ?? []).map((r) => `category:${r.pattern}`), ...(t.savingsRules ?? []).map((r) => `savings:${r.pattern}`)]);
  // A rule of a list given now, but not in it any more, is archived (kept for its history, deciding nothing).
  const dropped: Change[] = things
    .filter((x) => x.type === "rule" && !x.archived && lists[x.data.list as keyof typeof lists] && !keep.has(x.key ?? ""))
    .map((x) => ({ op: "setThing", id: x.id, set: { archived: true } }));
  return [
    ...dropped,
    ...(t.accounts ?? []).map((a, i) => put({ type: "account", key: a.name, name: a.name, data: accountData(acc({ ledger: true, ...a }), i + 1) })),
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
}

export function createTally(o: TallyOptions) {
  const { store } = o;
  const ctx = (): StepContext => stepContext({ today: o.today?.(), id: o.id });
  const view = async () => {
    const core: Core = await store.load();
    return { core, rows: project(core).rows };
  };

  return {
    store,

    /** Tell tally about your accounts, categories, people and rules. */
    tell: async (t: Telling) => store.apply(tellingChanges(t, (await store.load()).things)),

    /** Bank lines in, as facts (nothing decided yet). Lines tally already has are left out. Every line's account must be one you told tally about. */
    async import(rows: ImportRow[]) {
      const core = await store.load();
      const known = new Set(accountsFrom(core.things).map((a) => a.name));
      const unknown = [...new Set(rows.map((r) => r.account).filter((a) => !known.has(a)))];
      if (unknown.length) throw new Error(`Unknown account ${unknown.map((a) => `"${a}"`).join(", ")}: tell tally about it first (tell({ accounts }))`);
      const { perRow, skipped } = importStep(core, rows, ctx());
      await store.apply(perRow.flat());
      return { created: perRow.length, skipped };
    },

    /**
     * Decide what nobody has decided yet: the whole pipeline (core/pipeline.ts; the model step asks a
     * model only with `ask`). Amounts are counted in EUR: a line in another currency with no EUR value can't be counted, so
     * it is marked for review (never left out silently) and listed in `noEurValue`.
     */
    async run(only?: { steps?: readonly StepName[]; from?: string }) {
      const c = ctx();
      const steps = await runPipeline(store, { ...c, ask: o.ask, fetch: o.fetch, ...only });
      const core = await store.load();
      const current = currentOf(core.judgments);
      const open = project(core).rows.filter((r) => r.amountEur === null && !current("fact", r.id, "review")?.value);
      await store.apply(open.flatMap((r): Change[] => [
        { op: "judge", judgment: { of: r.id, field: "review", value: true, by: "rule", reason: "No EUR value" } },
        { op: "judge", judgment: { of: r.id, field: "notes", value: [r.notes, `No EUR value for this ${r.origCurrency ?? ""} line: give its EUR amount to count it`].filter(Boolean).join(" · "), by: "rule" } },
      ]));
      return { ...steps, noEurValue: open.length };
    },

    /** The rows as tally sees them now, optionally only those from..to ("YYYY-MM-DD", both included). */
    async rows(range: { from?: string; to?: string } = {}): Promise<Txn[]> {
      return (await view()).rows.filter((r) => (!range.from || r.date >= range.from) && (!range.to || r.date <= range.to));
    },

    /** Your money by month: income, spending after shares and paybacks, saving. One month when given ("YYYY-MM"). */
    async report<M extends string | undefined = undefined>(month?: M): Promise<M extends string ? MonthReport | undefined : Report> {
      const { core, rows } = await view();
      const report = buildReport(rows, { tags: categoryTags(core.things), accounts: accountsFrom(core.things) });
      return (month ? report.months.find((m) => m.month === month) : report) as M extends string ? MonthReport | undefined : Report;
    },

    /** Take back a decision (every judgment in its batch); what was decided before speaks again. */
    undo: (batch: string) => store.apply([{ op: "undoBatch", batch }]),
  };
}

export type Tally = ReturnType<typeof createTally>;
