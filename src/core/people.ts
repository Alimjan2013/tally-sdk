/**
 * People (you, partner, friends, family), the bank names that mean them.
 * What people owe you is its own ledger (debts.ts).
 */
import { defineEntity, f } from "./entity";
import { bankPeople, notAPerson, withPeople } from "./everyone";
import { thingUpdate, type Ledger } from "./view";
import { peopleOf, toPerson } from "./merged";

/** "other": a landlord, a company, anyone you only lay money out for (a deposit, an advance) and get it back from. */
export const RELATIONS = ["me", "partner", "friend", "family", "other"] as const;
export type Relation = (typeof RELATIONS)[number];

export interface Person {
  id: string;
  name: string;
  relation: Relation;
  /** How banks print this person's name. */
  aliases: string[];
  notes: string;
  archived: boolean;
  /** Other people you said are the same one. Their bank names are in `aliases` too. */
  also?: { id: string; name: string; aliases: string[] }[];
}

export interface PersonInput {
  name?: string;
  relation?: Relation;
  aliases?: string[];
  notes?: string;
  archived?: boolean;
}

const person = defineEntity<Person, PersonInput>({
  entity: "person",
  type: "person",
  toRow: toPerson,
  fields: { name: f.name(100), relation: f.oneOf("relation", RELATIONS, "friend"), aliases: f.names("aliases"), notes: f.text("notes"), archived: f.flag("archived") },
});
export const validatePerson = person.validate;

const nameTaken = (p: Person) => `There is already someone called ${p.name}${p.archived ? " (archived)" : ""}. Give this person another name.`;
const same = (n: string) => n.trim().toLowerCase();

/** Two people with one name can't be told apart in a list or a balance. Someone merged into this person is no other. */
async function nameIsFree(io: Ledger, name: string | undefined, id?: string, also: Person["also"] = []) {
  const all = (await person.list(io)).filter((p) => !also.some((x) => x.id === p.id));
  const now = all.find((p) => p.id === id);
  if (name === undefined || (now && same(now.name) === same(name))) return;
  const other = all.find((p) => p.id !== id && same(p.name) === same(name));
  if (other) throw new Error(nameTaken(other));
}

export async function createPerson(io: Ledger, input: PersonInput): Promise<Person> {
  await nameIsFree(io, input.name);
  return person.create(io, input);
}

export async function updatePerson(io: Ledger, id: string, input: PersonInput): Promise<Person> {
  const p = (await withPeople(io, [id])).people.find((x) => x.id === id);
  await nameIsFree(io, input.name, id, p?.also);
  // Someone only the bank names is a person too: their payments would silently become this one's.
  const renamed = p && input.name !== undefined && same(input.name) !== same(p.name);
  const bank = renamed && bankPeople(await io.load()).find((x) => same(x.name) === same(input.name!));
  if (bank) throw new Error(nameTaken(bank));
  // Going by the name of someone merged into them: `was` is what they are called again if the two are split.
  const taken = (n: string) => p?.also?.some((x) => same(x.name) === same(n));
  if (p && input.name !== undefined && taken(input.name) && !taken(p.name)) {
    const t = (await io.load()).things.find((x) => x.id === id)!;
    await io.write([thingUpdate(id, { data: { ...t.data, was: p.name } })]);
  }
  // The names of someone merged into them stay with that one, for when they are split again. One both have stays with both.
  const own = new Set<string>((await io.load()).things.find((t) => t.id === id)?.data.aliases);
  const theirs = new Set(p?.also?.flatMap((x) => [x.name, ...x.aliases]).filter((a) => !own.has(a)));
  await person.update(io, id, input.aliases ? { ...input, aliases: input.aliases.filter((a) => !theirs.has(a)) } : input);
  // A bank that prints their old name still means them.
  const l = await io.load();
  if (p && input.name !== undefined && p.name !== input.name && bankPeople(l).some((x) => x.name === p.name)) {
    const t = l.things.find((x) => x.id === id)!;
    await io.write([thingUpdate(id, { data: { ...t.data, aliases: [...(t.data.aliases ?? []), p.name] } })]);
  }
  return (await io.load()).people.find((x) => x.id === id)!;
}

/**
 * Says two people are one: `id` goes into `into`, with everything between you and them. A partner always stays, since
 * the joint account hangs on them. `splitPerson(id)` takes it back.
 */
export async function mergePeople(io: Ledger, id: string, into: string): Promise<{ id: string; into: string }> {
  const l = await withPeople(io, [id, into]);
  const [a, b] = [id, into].map((x) => l.people.find((p) => p.id === x));
  if (!a || !b) throw new Error("No such person.");
  if (a === b) throw new Error("That is the same person already.");
  if (a.relation === "me" || b.relation === "me") throw new Error("You can't be merged with someone else.");
  const [gone, stays] = a.relation === "partner" ? [b, a] : [a, b];
  await io.write([thingUpdate(gone.id, { data: { ...l.things.find((t) => t.id === gone.id)!.data, into: stays.id } })]);
  return { id: gone.id, into: stays.id };
}

/**
 * Takes someone out of the person they were merged into: their own name and payments again. If the other one went by
 * that name, they get back the one they had before.
 */
export async function splitPerson(io: Ledger, id: string): Promise<void> {
  const before = await io.load();
  const t = before.things.find((x) => x.type === "person" && x.id === id);
  if (!t?.data.into) throw new Error("Nobody to split off.");
  const { into: _into, ...data } = t.data;
  const things = before.things.map((x) => (x === t ? { ...t, data } : x));
  const leaves = peopleOf(things).find((p) => p.id === id)!;
  const names = new Set([leaves, ...(leaves.also ?? [])].map((x) => same(x.name)));
  const stays = peopleOf(things).find((p) => p.id !== id && [p, ...(p.also ?? [])].some((x) => x.id === t.data.into))!;
  const back = things.filter((x) => x.data.was && names.has(same(x.name)) && [stays, ...(stays.also ?? [])].some((y) => y.id === x.id));
  for (const x of back) await nameIsFree(io, x.data.was, x.id);
  await io.write([
    thingUpdate(id, { data }),
    ...back.map((x) => {
      const { was, ...rest } = x.data;
      return thingUpdate(x.id, { name: was, data: rest });
    }),
  ]);
}

const ORDER = ["me", "partner", "family", "friend", "other"];

/** Everyone you share money with: the people you told tally about first, then who the bank names. */
export async function listPeople(io: Ledger): Promise<Person[]> {
  const l = await io.load();
  return [...l.people, ...bankPeople(l).filter((p) => !notAPerson(p.name))].sort((a, b) => +a.archived - +b.archived || ORDER.indexOf(a.relation) - ORDER.indexOf(b.relation) || a.name.localeCompare(b.name));
}
