/**
 * One definition per kind of thing you set up (people, trips, groups): the same field list validates a
 * request and builds the thing. A thing keeps its name in `name` and every other field in `data`.
 */
import type { Thing } from "../project";
import type { Db } from "./client";
import { load, write } from "./core";
import { thingInsert, thingUpdate } from "../view";

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A field: a check that returns the cleaned value or an error text, and the value a new thing starts with. */
export interface Field {
  check: (v: unknown) => { ok: unknown } | string;
  /** Used when creating and the request leaves the field out. */
  init: unknown;
  required?: boolean;
}

export const f = {
  name: (max: number): Field => ({ init: undefined, required: true, check: (v) => (typeof v !== "string" || !v.trim() || v.length > max ? `name is required (max ${max} characters)` : { ok: v.trim() }) }),
  text: (key: string, max = 2000): Field => ({ init: "", check: (v) => (typeof v !== "string" || v.length > max ? `${key} must be text` : { ok: v }) }),
  day: (key: string): Field => ({ init: null, check: (v) => (v === null || (typeof v === "string" && DAY.test(v)) ? { ok: v } : `${key} must be YYYY-MM-DD or null`) }),
  flag: (key: string): Field => ({ init: false, check: (v) => (typeof v === "boolean" ? { ok: v } : `${key} must be true or false`) }),
  oneOf: (key: string, options: readonly string[], init: string): Field => ({ init, check: (v) => (options.includes(v as string) ? { ok: v } : `${key} must be one of ${options.join(", ")}`) }),
  names: (key: string): Field => ({
    init: [],
    check: (v) => (!Array.isArray(v) || v.length > 20 || v.some((a) => typeof a !== "string" || a.length > 100) ? `${key} must be a list of names` : { ok: [...new Set<string>(v.map((a: string) => a.trim()).filter(Boolean))] }),
  }),
};

export function defineEntity<T extends { id: string }, I extends object>(def: {
  /** Error text: "person", "trip", "group". */
  entity: string;
  type: Thing["type"];
  /** For events: which kind ("trip", "group"). */
  kind?: string;
  toRow: (t: Thing) => T;
  fields: Record<keyof I & string, Field>;
  /** A check across fields, run on the validated body. */
  after?: (out: I) => string | undefined;
}) {
  const keys = Object.keys(def.fields) as (keyof I & string)[];
  const mine = (t: Thing) => t.type === def.type && (!def.kind || t.data.kind === def.kind);
  const get = async (db: Db, id: string): Promise<T | null> => {
    const t = (await load(db)).things.find((x) => x.id === id && mine(x));
    return t ? def.toRow(t) : null;
  };
  const split = (values: Record<string, unknown>) => {
    const { name, archived, ...data } = values;
    return { name: name as string | undefined, archived: archived as boolean | undefined, data: def.kind ? { kind: def.kind, ...data } : data };
  };
  return {
    get,
    list: async (db: Db): Promise<T[]> => (await load(db)).things.filter(mine).map(def.toRow),
    /** The cleaned request, or the text of what is wrong with it. */
    validate(body: any, creating: boolean): I | string {
      if (body == null || typeof body !== "object") return "body must be a JSON object";
      const out: Record<string, unknown> = {};
      for (const k of keys) {
        const field = def.fields[k];
        if (!(k in body)) {
          if (creating && field.required) return field.check(undefined) as string;
          continue;
        }
        const r = field.check(body[k]);
        if (typeof r === "string") return r;
        out[k] = r.ok;
      }
      const why = def.after?.(out as I);
      if (why) return why;
      if (!creating && !Object.keys(out).length) return "nothing to change";
      return out as I;
    },
    async create(db: Db, input: I): Promise<T> {
      const id = crypto.randomUUID();
      const v = split(Object.fromEntries(keys.map((k) => [k, (input as any)[k] ?? def.fields[k].init])));
      await write(db, [thingInsert({ id, type: def.type, name: v.name!, data: v.data, archived: v.archived })]);
      return (await get(db, id))!;
    },
    async update(db: Db, id: string, input: I): Promise<T> {
      const t = (await load(db)).things.find((x) => x.id === id && mine(x));
      if (!t) throw new Error(`No such ${def.entity}.`);
      const v = split(Object.fromEntries(keys.filter((k) => (input as any)[k] !== undefined).map((k) => [k, (input as any)[k]])));
      await write(db, [thingUpdate(id, { name: v.name, archived: v.archived, data: { ...t.data, ...v.data } })]);
      return (await get(db, id))!;
    },
  };
}
