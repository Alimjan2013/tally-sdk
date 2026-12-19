/**
 * The one way tally decides. Facts come in from outside (bank lines, receipts, balance readings) and nothing
 * is decided where they come in. Then each step reads your data and returns judgments, in this order:
 *
 *   value      EUR values for lines in another currency, from your conversions into it (core/fx.ts)
 *   rules      your row rules, then your merchant rules, for bank lines nobody has decided yet
 *   transfers  the two sides of a move between your accounts; savings and settlements with no other side
 *   receipts   waiting receipts, invoices and bookings onto their bank line
 *   groups     shared events: claims onto bank rows, your part of the event on your rows (core/steps/groups.ts)
 *   settle     money in that pays back someone who owes you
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
import { receiptsStep } from "./steps/receipts";
import { settleStep } from "./debts";
import { valueStep } from "./fx";
import { transfersStep } from "./match";
import { modelStep, type Asker } from "./steps/model";
import { recurringStep } from "./steps/recurring";
import { groupsStep, type GroupState } from "./steps/groups";
import type { Change, Store } from "./store";
import { viewOf, type Loaded } from "./view";

export interface PipelineContext extends StepContext {
  /** Transfers are matched from this day on. */
  from: string;
  /** Asks a model about rows rules and history leave open; none: those rows stay open. */
  ask?: Asker;
  /** For exchange rates (foreign receipts). */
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
  rules: (l, ctx) => rulesStep(l.core, ctx),
  transfers: transfersStep,
  receipts: receiptsStep,
  groups: async (l, ctx) => {
    const io = ctx.groups;
    const groups: GroupState[] = io ? await io.load() : [];
    if (!groups.length) return { summary: { linked: 0, created: 0, rows: 0, released: 0, refused: [] }, changes: groupsStep(l, [], ctx).changes };
    const r = groupsStep(l, groups, ctx);
    return { summary: r.summary, changes: r.changes, after: r.links.length || r.created.length ? () => io!.save(r.links, r.created) : undefined };
  },
  settle: settleStep,
  model: modelStep,
  recurring: recurringStep,
} satisfies Record<string, Step>;

export type StepName = keyof typeof PIPELINE;
export const STEPS = Object.keys(PIPELINE) as StepName[];

export interface PipelineOptions extends Partial<Omit<PipelineContext, "from">> {
  /** Transfers are matched from this day on (default: 60 days back). */
  from?: string | null;
  /** Only these steps (always in the pipeline's order). */
  steps?: readonly StepName[];
}

const contextOf = (o: PipelineOptions): PipelineContext => {
  const c = stepContext(o);
  return { ...c, from: o.from ?? daysBefore(c.today, 60), ask: o.ask, fetch: o.fetch };
};

/** Apply a step's decisions, 100 at a time: a decision is never split, and a failed chunk is decided again on the next run. */
async function applyAll(store: Store, changes: Change[][]) {
  for (let i = 0; i < changes.length; i += 100) await store.apply(changes.slice(i, i + 100).flat());
}

/** One step on the store now. With dryRun its changes are worked out and reported, not applied. */
export async function runStep<N extends StepName>(store: Store, name: N, o: PipelineOptions = {}, dryRun = false): Promise<Awaited<ReturnType<(typeof PIPELINE)[N]>>["summary"]> {
  const step = PIPELINE[name] as Step;
  const { summary, changes, after } = await step(viewOf(await store.load()), { ...contextOf(o), groups: store.groups });
  if (!dryRun) {
    await applyAll(store, changes);
    await after?.();
  }
  return summary as any;
}

export async function runPipeline(store: Store, o: PipelineOptions = {}): Promise<Partial<Record<StepName, unknown>>> {
  const want = new Set(o.steps ?? STEPS);
  const out: Partial<Record<StepName, unknown>> = {};
  for (const name of STEPS) if (want.has(name)) out[name] = await runStep(store, name, o).catch((e: Error) => ({ error: e.message }));
  return out;
}
