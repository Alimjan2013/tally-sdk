/**
 * The seam between deciding and saving. Steps look at the core (facts, judgments, things) and return
 * `Change` values; a `Store` loads the core and applies changes. Steps never see a database, so the same
 * money logic runs on the in-memory store (scripts, tests) and on Postgres (the Worker, PGlite on disk).
 *
 * A store is dumb on purpose: each change is one insert or update, in order, all or nothing. Every rule
 * about money lives above it. The two stores must agree; test/store-contract.test.ts runs the same cases
 * on both.
 */
import type { Core, Fact, Maker, SubjectType, Thing } from "./project";

export type NewFact = Omit<Fact, "created" | "externalId" | "account" | "data"> & Partial<Pick<Fact, "externalId" | "account" | "data">>;

export interface NewJudgment {
  /** Made by the store when left out. */
  id?: string;
  subject?: SubjectType;
  /** The subject's id. */
  of: string;
  field: string;
  /** null (or undefined) says "no value": a field taken off. */
  value: unknown;
  by: Maker;
  confidence?: number | null;
  reason?: string;
  /** Only a suggestion: decides nothing until taken. */
  proposed?: boolean;
  /** The decision it is part of: judgments one step made at once, undone together. */
  batch?: string | null;
}

export interface NewThing {
  /** Made by the store when left out. */
  id?: string;
  type: Thing["type"];
  /** With a key, a thing of the same type and key is replaced (name, data, archived), not added twice. */
  key?: string | null;
  name: string;
  data?: Record<string, unknown>;
  archived?: boolean;
}

export type Change =
  | { op: "addFact"; fact: NewFact }
  /** Correct a fact: each field given replaces the old one (data whole, not merged). */
  | { op: "setFact"; id: string; set: { externalId?: string; date?: string; amount?: number | null; data?: Record<string, unknown> } }
  | { op: "judge"; judgment: NewJudgment }
  /** Take back every judgment of a decision. */
  | { op: "undoBatch"; batch: string }
  | { op: "undoJudgment"; id: string }
  | { op: "putThing"; thing: NewThing }
  /** Each field given replaces the old one (data whole, not merged). */
  | { op: "setThing"; id: string; set: { name?: string; data?: Record<string, unknown>; archived?: boolean } }
  | { op: "removeThing"; id: string };

import type { GroupLink, GroupState, NewGroupPayment } from "./steps/groups";

/** Where a ledger was at: a store's own mark, only good for giving back to it. */
export interface Version {
  readonly version: string;
}

/** Someone else wrote to the ledger after these changes were worked out: work them out again. */
export class Changed extends Error {
  constructor() {
    super("The ledger changed meanwhile; nothing was saved.");
    this.name = "Changed";
  }
}

export interface Store {
  /** One user's whole core, judgments in the order they were made. */
  load(): Promise<Core>;
  /**
   * Apply the changes in order, in one transaction: all or nothing. With `seen` (a core this store loaded, or what
   * an earlier apply returned) they are only applied when nothing was written since; else it throws `Changed`.
   * Returns what to pass as `seen` next.
   */
  apply(changes: Change[], seen?: Core | Version): Promise<Version | void>;
  /** Shared events, when the store keeps them (Postgres): read for the "groups" step, and its links written back. */
  groups?: GroupsIO;
}

export interface GroupsIO {
  load(): Promise<GroupState[]>;
  save(links: GroupLink[], created: NewGroupPayment[]): Promise<void>;
}

const round3 = (n: number | null | undefined) => (n == null ? null : Math.round(n * 1000) / 1000);

/** The core with these changes made at the moment `at`. The one given is left as it was. */
export function applyTo(core: Core, changes: Change[], at: string, newId: () => string = () => crypto.randomUUID()): Core {
  const copy = <T>(v: T): T => structuredClone(v);
  const given = <T extends object>(set: T) => copy(Object.fromEntries(Object.entries(set).filter(([, v]) => v !== undefined)));
  const c: Core = { facts: [...core.facts], judgments: [...core.judgments], things: [...core.things] };
  const replace = <T>(list: T[], which: (x: T) => boolean, next: (x: T) => T) => list.forEach((x, i) => which(x) && (list[i] = next(x)));
  for (const ch of changes)
    switch (ch.op) {
      case "addFact":
        if (c.facts.some((f) => f.id === ch.fact.id)) throw new Error(`fact ${ch.fact.id} already exists`);
        c.facts.push({ externalId: null, account: null, data: {}, ...copy(ch.fact), created: at });
        break;
      case "setFact":
        replace(c.facts, (f) => f.id === ch.id, (f) => ({ ...f, ...given(ch.set) }));
        break;
      case "judge": {
        const j = ch.judgment;
        c.judgments.push({
          id: j.id ?? newId(),
          subjectType: j.subject ?? "fact",
          subjectId: j.of,
          field: j.field,
          value: copy(j.value ?? null),
          by: j.by,
          confidence: round3(j.confidence),
          reason: (j.reason ?? "").slice(0, 300),
          proposed: !!j.proposed,
          created: at,
          undone: null,
          batch: j.batch ?? null,
        });
        break;
      }
      case "undoBatch":
      case "undoJudgment":
        replace(c.judgments, (j) => !j.undone && (ch.op === "undoBatch" ? j.batch === ch.batch : j.id === ch.id), (j) => ({ ...j, undone: at }));
        break;
      case "putThing": {
        const t = ch.thing;
        const next = { name: t.name, data: copy(t.data ?? {}), archived: !!t.archived };
        const same = t.key != null && c.things.some((x) => x.type === t.type && x.key === t.key);
        if (same) replace(c.things, (x) => x.type === t.type && x.key === t.key, (x) => ({ ...x, ...next }));
        else c.things.push({ id: t.id ?? newId(), type: t.type, key: t.key ?? null, ...next });
        break;
      }
      case "setThing":
        replace(c.things, (t) => t.id === ch.id, (t) => ({ ...t, ...given(ch.set) }));
        break;
      case "removeThing":
        c.things = c.things.filter((x) => x.id !== ch.id);
        break;
    }
  return c;
}

/** A store kept in memory: nothing to install, gone when the process ends. For scripts, tests and demos. */
export function memoryStore(seed: Partial<Core> = {}, o: { now?: () => Date; id?: () => string } = {}): Store {
  const now = o.now ?? (() => new Date());
  let core: Core = { facts: [...(seed.facts ?? [])], judgments: [...(seed.judgments ?? [])], things: [...(seed.things ?? [])] };
  let writes = 0;
  /** How many writes each loaded core had seen. */
  const at = new WeakMap<Core, number>();
  return {
    load: async () => {
      const c = structuredClone(core);
      at.set(c, writes);
      return c;
    },
    apply: async (changes, seen) => {
      if (seen && ("version" in seen ? Number(seen.version) : at.get(seen)) !== writes) throw new Changed();
      core = applyTo(core, changes, now().toISOString(), o.id); // one write has one time, as in a database, so lines saved together keep their order
      return { version: String(++writes) };
    },
  };
}
