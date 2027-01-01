/**
 * The one way tally decides. Facts come in from outside (bank lines, receipts, balance readings) and nothing
 * is decided where they come in. Then each step reads your data and returns judgments, in this order:
 *
 *   value      EUR values for lines in another currency, from your conversions into it, or that day's rate (core/fx.ts)
 *   rules      your row rules, then your merchant rules, for bank lines nobody has decided yet
 *   transfers  money that came back whole; the two sides of a move between your accounts; savings and settlements with no other side
 *   receipts   waiting receipts, invoices and bookings onto their bank line
 *   groups     shared events: claims onto bank rows, your part of the event on your rows (core/steps/groups.ts)
 *   settle     refunds of a cost you split; money in from someone who owes you, or out to someone you owe
 *   model      rows still open: your earlier rows first, then the model (only with an AI key)
 *   recurring  subscriptions and fixed costs
 *
 * A step never sees a database: it gets the core as it stands and returns changes, one list per decision.
 * The pipeline applies them through the store before the next step looks, so every step works on what the
 * steps before it decided. Each step's result (or its error) is reported: a step that fails never stops
 * the next one, and nothing is dropped without saying so.
 */
import { daysBefore } from "./util";
import { stepContext, type StepContext } from "./steps/context";
import { rulesStep } from "./steps/rules";
import { splitRefunds } from "./steps/refunds";
import { receiptsStep } from "./steps/receipts";
import { settleStep } from "./debts";
import { valueStep } from "./fx";
import { transfersStep } from "./match";
import { cameBack } from "./steps/came-back";
import { modelStep, type Asker } from "./steps/model";
import { recurringStep } from "./steps/recurring";
import { doubles } from "./steps/doubles";
import { groupsStep, type GroupState } from "./steps/groups";
import { refreshRules, withWaiting } from "./start-account";
import { Changed, memoryStore, type Change, type Store, type Version } from "./store";
import type { Core } from "./project";
import { viewOf, type Loaded } from "./view";

export interface PipelineContext extends StepContext {
  /** Transfers are matched from this day on. */
  from: string;
  /** Asks a model about rows rules and history leave open; none: those rows stay open. */
  ask?: Asker;
  /** For exchange rates (foreign receipts, accounts in another currency). */
  fetch?: typeof fetch;
  /** Shared events (from the store, when it keeps them). */
  groups?: Store["groups"];
}

export interface StepResult {
  summary: unknown;
  changes: Change[][];
  /** Written after the changes, unless it is a dry run (the groups step's links into the group tables). */
  after?: () => Promise<void>;
}
export type Step = (l: Loaded, ctx: PipelineContext) => StepResult | Promise<StepResult>;

/** The steps, in order. */
export const PIPELINE = {
  value: valueStep,
  async rules(l, ctx) {
    const twice = doubles(l.core, ctx);
    const rules = refreshRules(l.things);
    if (!rules.length && !twice.length) return rulesStep(l.core, ctx);
    const gone = new Set(twice.flat().flatMap((c) => (c.op === "judge" ? [c.judgment.of] : [])));
    const now = memoryStore({ things: l.things });
    await now.apply(rules);
    const r = rulesStep({ ...l.core, facts: l.core.facts.filter((f) => !gone.has(f.id)), things: (await now.load()).things }, ctx);
    return { ...r, changes: [...(rules.length ? [rules] : []), ...twice, ...r.changes] };
  },
  transfers(l, ctx) {
    const back = cameBack(l, ctx);
    const r = transfersStep(l, ctx);
    return { summary: { ...r.summary, cameBack: back.length }, changes: [...back, ...r.changes] };
  },
  receipts: receiptsStep,
  groups: async (l, ctx) => {
    const io = ctx.groups;
    const groups: GroupState[] = io ? await io.load() : [];
    if (!groups.length) return { summary: { linked: 0, created: 0, rows: 0, released: 0 }, changes: groupsStep(l, [], ctx).changes };
    const r = groupsStep(l, groups, ctx);
    return { summary: r.summary, changes: r.changes, after: r.links.length || r.created.length ? () => io!.save(r.links, r.created) : undefined };
  },
  settle(l, ctx) {
    const back = splitRefunds(l, ctx);
    const r = settleStep(l, ctx, back.ids);
    return { summary: { ...r.summary, refunds: back.ids.size }, changes: [...back.changes, ...r.changes] };
  },
  // Waiting accounts too, so the answers are there on the day they count; not before you said what their kinds of line are.
  model: (l, ctx) => modelStep(withWaiting(l, true), ctx),
  recurring: recurringStep,
} satisfies Record<string, Step>;

export type StepName = keyof typeof PIPELINE;
export const STEPS = Object.keys(PIPELINE) as StepName[];

/** What each step did. A step that failed has only `error`. */
export type StepResults = { [N in StepName]?: Partial<Awaited<ReturnType<(typeof PIPELINE)[N]>>["summary"]> & { error?: string } };

export interface PipelineOptions extends Partial<Omit<PipelineContext, "from">> {
  /**
   * Transfers are matched from this day on. Default: 60 days back, or a few days before the oldest line nobody
   * has decided yet when that is older (a first import of a year of history pairs the whole year).
   */
  from?: string | null;
  /** Only these steps (always in the pipeline's order). */
  steps?: readonly StepName[];
}

const contextOf = (o: PipelineOptions, core: Core): PipelineContext => {
  const c = stepContext(o, core.things);
  return { ...c, from: o.from ?? daysBefore(c.today, 60), ask: o.ask, fetch: o.fetch };
};

/** Everything a decision is about: its bank rows, documents, people and things. */
const subjectsOf = (value: { of?: string; id?: string; value?: any }) =>
  [value.of ?? value.id, value.value?.txn, typeof value.value === "string" ? value.value : null].filter((x): x is string => !!x);

/** What was decided or taken back between two loads. */
function decidedBetween(before: Core, now: Core): Set<string> {
  const had = new Map(before.judgments.map((j) => [j.id, j.undone]));
  return new Set(now.judgments.filter((j) => !had.has(j.id) || had.get(j.id) !== j.undone).flatMap((j) => subjectsOf({ of: j.subjectId, value: j.value })));
}

/**
 * Apply a step's decisions, 100 at a time (a decision is never split), worked out from `seen`. Two runs can
 * overlap (a sync, an import, a split, you answering in the Inbox), so when someone wrote in between, the
 * decisions about anything they touched are dropped (the next run looks at those again) and the rest are applied.
 * Without this, two runs would book the same repayment twice.
 */
async function applyAll(store: Store, seen: Core, changes: Change[][]): Promise<void> {
  let left = changes;
  let at: Core | Version = seen;
  let last = seen;
  for (let tries = 0; left.length; ) {
    const chunk = left.slice(0, 100);
    try {
      at = (await store.apply(chunk.flat(), at)) ?? at;
      left = left.slice(100);
    } catch (e) {
      if (!(e instanceof Changed) || ++tries > 5) throw e;
      const now = await store.load();
      // Our own earlier chunks are in there too, but no later decision is about the same rows.
      const touched = decidedBetween(last, now);
      left = left.filter((d) => !d.some((ch) => ch.op === "judge" && subjectsOf(ch.judgment).some((id) => touched.has(id))));
      at = last = now;
    }
  }
}

/** One step on the store now. With dryRun its changes are worked out and reported, not applied. */
export async function runStep<N extends StepName>(store: Store, name: N, o: PipelineOptions = {}, dryRun = false): Promise<Awaited<ReturnType<(typeof PIPELINE)[N]>>["summary"]> {
  const step = PIPELINE[name] as Step;
  for (let tries = 1; ; tries++) {
    const core = await store.load();
    const { summary, changes, after } = await step(viewOf(core), { ...contextOf(o, core), groups: store.groups });
    if (dryRun) return summary as any;
    if (!after) {
      await applyAll(store, core, changes);
      return summary as any;
    }
    // Decisions with something to save beside them belong together: all of them, or the step is worked out again.
    try {
      if (changes.length) await store.apply(changes.flat(), core);
      await after();
      return summary as any;
    } catch (e) {
      if (!(e instanceof Changed) || tries > 5) throw e;
    }
  }
}

function matchFrom(core: Core, today: string): string {
  const decided = new Set(core.judgments.filter((j) => (j.field === "kind" || j.field === "ignore") && !j.undone && !j.proposed).map((j) => j.subjectId));
  const oldest = core.facts.filter((f) => f.type === "bank" && !decided.has(f.id)).map((f) => f.date).sort()[0];
  const usual = daysBefore(today, 60);
  // The other side of a transfer can be a few days earlier.
  return oldest && daysBefore(oldest, 5) < usual ? daysBefore(oldest, 5) : usual;
}

export async function runPipeline(store: Store, o: PipelineOptions = {}): Promise<StepResults> {
  const want = new Set(o.steps ?? STEPS);
  const out: Partial<Record<StepName, unknown>> = {};
  if (o.from == null && want.has("transfers")) o = { ...o, from: await store.load().then((core) => matchFrom(core, contextOf(o, core).today)).catch(() => null) };
  for (const name of STEPS) if (want.has(name)) out[name] = await runStep(store, name, o).catch((e: Error) => ({ error: e.message }));
  return out as StepResults;
}
