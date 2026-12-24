/**
 * The core as steps and screens see it: facts, judgments and things, projected into rows, documents, balances,
 * debts and people, with the deciding judgment for any (subject, field). Pure: no database.
 *
 * Changes are values (store.ts). A decision is the judgments one step made at once, sharing a `batch` id:
 * undoing it marks them undone, and whatever was decided before speaks again. No "before" values are kept:
 * the history is the judgments.
 */
import { asMerged } from "./merged";
import { currentOf, project, type Core, type Current, type Judgment, type Maker, type State, type SubjectType, type Thing } from "./project";
import type { Change, NewThing } from "./store";

export interface Loaded extends State {
  core: Core;
  /** The deciding judgment for a (subject, field), or undefined. */
  current: Current;
  things: Thing[];
}

export function viewOf(from: Core): Loaded {
  const core = asMerged(from);
  return { ...project(core), core, things: core.things, current: currentOf(core.judgments) };
}

/**
 * What the bank itself wrote beside a line (which product or pocket it is of), whatever your notes say now. Lines
 * from before facts kept it have it in the note they came with.
 */
export function bankNotesOf(l: Pick<Loaded, "core">): (factId: string) => string {
  const facts = new Map(l.core.facts.map((f) => [f.id, f]));
  const first = new Map<string, string>();
  for (const j of l.core.judgments) if (j.field === "notes" && (j.by === "legacy" || j.by === "import") && !j.undone && j.value && !first.has(j.subjectId)) first.set(j.subjectId, String(j.value));
  return (id) => facts.get(id)?.data.bankNotes ?? first.get(id) ?? "";
}

export interface JudgeInput {
  subject?: SubjectType;
  id: string;
  field: string;
  /** null (or undefined) says "no value": a field taken off. */
  value: unknown;
  by: Maker;
  confidence?: number | null;
  reason?: string;
  /** Only a suggestion: decides nothing until taken. */
  proposed?: boolean;
  batch?: string | null;
}

/** One new judgment. */
export const judge = ({ id, ...j }: JudgeInput): Change => ({ op: "judge", judgment: { ...j, of: id } });

/** Several fields of one subject decided together (one decision). */
export const judgeFields = (base: Omit<JudgeInput, "field" | "value">, fields: Record<string, unknown>): Change[] =>
  Object.entries(fields)
    .filter(([, v]) => v !== undefined)
    .map(([field, value]) => judge({ ...base, field, value }));

/** Take back every judgment of a decision. */
export const undoBatch = (batch: string): Change => ({ op: "undoBatch", batch });

/** Take back one judgment. */
export const undoJudgment = (id: string): Change => ({ op: "undoJudgment", id });

/** The fields of a bank row as it now stands, for a judgment only when they change. */
export function changed(cur: Record<string, unknown>, next: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(next)) if (v !== undefined && JSON.stringify(cur[k] ?? null) !== JSON.stringify(v ?? null)) out[k] = v;
  return out;
}

// ---------- things ----------

/** A new thing; with a key, the thing of that type and key is replaced. */
export const thingInsert = (thing: NewThing): Change => ({ op: "putThing", thing });

/** Each field given replaces the old one. */
export const thingUpdate = (id: string, set: { name?: string; data?: Record<string, unknown>; archived?: boolean }): Change => ({ op: "setThing", id, set });

export const thingsOf = (l: Pick<Loaded, "things">, type: Thing["type"]) => l.things.filter((t) => t.type === type);

/** Decisions: the judgments a step made at once, newest first. */
export interface Decision {
  id: string;
  /** The bank row the decision was about, if any. */
  txnId: string | null;
  step: Maker;
  /** Each field the decision set on the row, plus what it said about documents and people. */
  result: Record<string, any>;
  judgments: Judgment[];
  confidence: number | null;
  reason: string;
  applied: boolean;
  undone: boolean;
  at: string;
}

export function decisions(l: Loaded): Decision[] {
  const bank = new Set(l.rows.map((r) => r.id));
  const by = new Map<string, Judgment[]>();
  for (const j of l.core.judgments as (Judgment & { batch?: string | null })[]) if (j.batch) (by.get(j.batch) ?? by.set(j.batch, []).get(j.batch)!).push(j);
  // Reversed first, so of two made in the same millisecond the later one still comes first.
  return [...by]
    .reverse()
    .map(([id, js]) => {
      const onRow = js.find((j) => j.subjectType === "fact" && bank.has(j.subjectId));
      const result: Record<string, any> = {};
      for (const j of js) {
        if (j.subjectType === "fact" && bank.has(j.subjectId)) result[j.field] = j.value;
        else if (j.subjectType === "fact" && j.field === "entry") result.link = j.subjectId;
        else if (j.subjectType === "person" && j.field === "debt") (result.debt = j.id), (result.person = j.subjectId);
      }
      const first = js[0];
      return {
        id,
        txnId: onRow?.subjectId ?? (js.find((j) => j.field === "entry")?.value as string | undefined) ?? null,
        step: first.by,
        result,
        judgments: js,
        confidence: first.confidence,
        reason: first.reason,
        applied: !first.proposed,
        undone: js.every((j) => !!j.undone),
        at: first.created,
      };
    })
    .sort((a, b) => b.at.localeCompare(a.at));
}

/** One user's ledger as operations see it: the projected core, and changes in. */
export interface Ledger {
  load(): Promise<Loaded>;
  write(changes: Change[]): Promise<void>;
}
