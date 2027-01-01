/**
 * People as an AI reads and writes them: a code instead of a name, here and nowhere behind it. What goes out has codes
 * (core/mask.ts); what comes in may have a code or a name the user typed, and a tool gets the name or the person's id.
 */
import { notAPerson } from "../../core/everyone";
import { codesFor, forOutsideAi, PERSON_CODE, personCode, type Codes } from "../../core/mask";
import { bankText } from "../../core/report";
import type { LedgerStore } from "../../sqlite/ledger";
import { view } from "../reads";
import { shortIds, walk, WrongId } from "./ids";

/** Where a tool takes a person, and where it takes words to search for. */
const PERSON = new Set(["person", "other"]);
const SEARCH = "text";
/** Where it takes a name exactly as an answer gave it. */
const EXACT = new Set(["account", "category", "to", "remove_shop_rules"]);

export interface Pages {
  /** The address of a person's page up to the code, and of a payment up to its id. */
  person?: string;
  payment?: string;
}

/** A company is no secret, and a shop by that name has to stay readable. */
const everyone = async (store: LedgerStore) => (await store.people.list()).filter((p) => p.relation !== "other" || !notAPerson(p.name));

/** WeChat prints a nickname with the real name behind it, "li(李小明)": a name of theirs nobody told tally. */
const BEHIND = /^(.*?)[(（]([^)）]*\p{Script=Han}[^)）]*)[)）]/u;

async function codes(store: LedgerStore): Promise<Codes> {
  const [people, categories, { accounts }, places, rows] = await Promise.all([everyone(store), store.categories.list(), view(store, "accounts"), store.places.list(), store.rows.list()]);
  const printed = new Map(rows.map((r) => [r.id, bankText(r)]));
  const also = new Map(places.people.map((p) => [p.personId, [...new Set(p.entries.flatMap((e) => BEHIND.exec(printed.get(e.id) ?? "") ?? []))].filter((n) => /\p{Script=Han}/u.test(n))]));
  return codesFor(people.map((p) => ({ ...p, aliases: [...p.aliases, ...(also.get(p.id) ?? [])] })), [...categories, ...accounts.map((a) => a.name)], (name) => !notAPerson(name));
}

/** More people than this and the AI makes the rest of the addresses itself, the same way. */
const LINKS = 20;

/** An answer as the AI gets it, with where the user can see who and what is meant. */
export async function answer(store: LedgerStore, said: unknown, pages: Pages): Promise<Record<string, unknown>> {
  const out = shortIds(forOutsideAi(said, await codes(store))) as Record<string, unknown>;
  const found = [...new Set(JSON.stringify(out).match(PERSON_CODE) ?? [])];
  return {
    ...out,
    ...(found.length && pages.person ? { who_is_who: Object.fromEntries(found.slice(0, LINKS).map((c) => [c, pages.person + c])) } : {}),
    ...(found.length && pages.payment ? { see_a_payment: `${pages.payment}<its id>` } : {}),
  };
}

export const problem = async (store: LedgerStore, e: Error) => (e instanceof WrongId ? e.message : forOutsideAi(e.message, await codes(store)));

/** What a tool was given, with people for codes. */
export async function fromCodes<T>(store: LedgerStore, input: T): Promise<T> {
  if (!JSON.stringify(input ?? null).match(PERSON_CODE)) return input;
  const people = await everyone(store);
  // Someone joined into another keeps their old code: a chat from before may still use it.
  const personOf = (code: string) => {
    const found = people.filter((p) => [p.id, ...(p.also ?? []).map((x) => x.id)].some((id) => personCode(id).toLowerCase() === code.toLowerCase()));
    if (found.length !== 1) throw new WrongId(found.length ? `${code} stands for several people. Give the person_id from the people tool.` : `Nobody has the code ${code}.`);
    return found[0]!;
  };
  const isCode = (s: string) => s.trim().replace(PERSON_CODE, "") === "";
  let given: Map<string, string> | undefined;
  if (Object.keys(flat(input)).some((k) => EXACT.has(k))) {
    const [known, categories, { accounts }, rules] = await Promise.all([codes(store), store.categories.list(), view(store, "accounts"), store.rules.list()]);
    given = new Map([...categories, ...accounts.map((a) => a.name), ...rules.map((r) => r.merchant)].map((name) => [forOutsideAi(name, known), name]));
  }
  const named = walk(input, (s, key) => {
    if (!s.match(PERSON_CODE) || (key === SEARCH && isCode(s))) return s;
    if (PERSON.has(key) && isCode(s)) return personOf(s.trim()).id;
    return (EXACT.has(key) && given?.get(s)) || s.replace(PERSON_CODE, (c) => personOf(c).name);
  }) as Record<string, unknown>;
  // A search goes by every name a bank has for them.
  if (named[SEARCH]) named[SEARCH] = [...new Set([named[SEARCH]].flat().flatMap((s) => (isCode(String(s)) ? ((p) => [p.name, ...p.aliases])(personOf(String(s).trim())) : [s])))];
  return named as T;
}

/** The keys of every object in a value. */
function flat(v: unknown, out: Record<string, true> = {}): Record<string, true> {
  if (Array.isArray(v)) v.forEach((x) => flat(x, out));
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) (out[k] = true), flat(x, out);
  return out;
}
