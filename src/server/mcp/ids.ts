/**
 * Ids as an AI reads and writes them: the first eight characters. A list of payments is a third ids otherwise, and a
 * model copies a long one wrong. A full id is taken too. Only here: everything behind the MCP server knows full ids.
 */
import { z } from "zod";
import type { Db } from "../../core/db/client";

const SHORT = /^[\da-f]{8}$/i;
const FULL = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
export const ID = z.string().regex(/^[\da-fA-F]{8}(?:-[\da-fA-F]{4}){3}-[\da-fA-F]{12}$|^[\da-fA-F]{8}$/, "an id as a tool gave it");

/** Where a tool takes an id. A person can also be given by name. */
const TAKES = new Set(["id", "payment_id", "payment_ids", "event", "receipt_id", "entry_id", "like_payment", "change_id", "proposal_id", "person", "other"]);
const NAMES = new Set(["person", "other"]);

const walk = (v: unknown, f: (s: string, key: string) => string, key = ""): unknown =>
  typeof v === "string" ? f(v, key) : Array.isArray(v) ? v.map((x) => walk(x, f, key)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, f, k)])) : v;

/** Every id in an answer, short. Only a text that is nothing but an id. */
export const shortIds = (v: unknown) => walk(v, (s) => (FULL.test(s) ? s.slice(0, 8) : s));

const TABLES = ["facts", "judgments", "things", "ai_changes", "ai_proposals"];

/** It names only ids, so it is told as it is: the mask would take one of digits alone for a number. */
export class WrongId extends Error {}

/** The full ids behind the short ones in what a tool was given. */
export async function fullIds<T>(db: Db, input: T): Promise<T> {
  const asked = new Set<string>();
  walk(input, (s, key) => (TAKES.has(key) && SHORT.test(s) && asked.add(s.toLowerCase()), s));
  if (!asked.size) return input;
  // By range, so the primary key finds them.
  const rows = await db.query<{ short: string; id: string }>(
    `select w.short, x.id::text from unnest($1::text[]) as w(short) cross join lateral (${TABLES.map((t) => `select id from ${t} where id between (w.short || '-0000-0000-0000-000000000000')::uuid and (w.short || '-ffff-ffff-ffff-ffffffffffff')::uuid`).join(" union ")}) x`,
    [[...asked]],
  );
  return walk(input, (s, key) => {
    if (!TAKES.has(key) || !SHORT.test(s)) return s;
    const found = rows.filter((r) => r.short === s.toLowerCase());
    if (found.length > 1) throw new WrongId(`More than one thing has an id that starts with ${s}: ${found.map((r) => r.id).join(", ")}. Give the full one.`);
    if (!found.length && !NAMES.has(key)) throw new WrongId(`Nothing has the id ${s}.`);
    return found[0]?.id ?? s;
  }) as T;
}
