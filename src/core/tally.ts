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
import { project, type Core } from "./project";
import { buildReport, categoryTags, type CategoryAnswer, type MonthReport, type Report, type Txn } from "./report";
import type { Rule } from "./rule-engine";
import { stepContext, type StepContext } from "./steps/context";
import { importStep, type ImportRow } from "./steps/import";
import { rulesStep } from "./steps/rules";
import type { Change, NewThing, Store } from "./store";

/** What you tell tally about yourself. Each kind is kept by name or id, so telling it again replaces it. */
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

function tellingChanges(t: Telling): Change[] {
  const put = (thing: NewThing): Change => ({ op: "putThing", thing });
  return [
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
    tell: (t: Telling) => store.apply(tellingChanges(t)),

    /** Bank lines in, as facts (nothing decided yet). Lines tally already has are left out. */
    async import(rows: ImportRow[]) {
      const { perRow, skipped } = importStep(await store.load(), rows, ctx());
      await store.apply(perRow.flat());
      return { created: perRow.length, skipped };
    },

    /** Decide what nobody has decided yet. For now the rules step; the other pipeline steps follow. */
    async run() {
      const { perRow, summary } = rulesStep(await store.load(), ctx());
      await store.apply(perRow.flat());
      return { rules: summary };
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
