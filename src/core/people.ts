/**
 * People (you, partner, friends, family) and the bank names that mean them, trips, and who put
 * money into the joint account. What people owe you is its own ledger (debts.ts); trips are tags (trips.ts).
 *
 * Every amount here follows the ledger rule: bank rows are the only key. A trip's total is what
 * its expense rows paid; your part is each row's share (a split lowers it).
 */
import { r2 } from "./util";
import { defineEntity, f } from "./entity";
import { bankPeople, notAPerson, withPeople } from "./everyone";
import { thingUpdate, type Ledger } from "./view";
import { isTransfer, type Txn } from "./report";
import { isJoint, type AccountDef } from "./accounts";
import { accountsFrom } from "./know";
import { ownOutflows, topUpsBy, type OwnOutflow } from "./joint";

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

// ---------- Neon ----------

const toPerson = (t: { id: string; name: string; data: Record<string, any>; archived: boolean }): Person => ({ id: t.id, name: t.name, relation: t.data.relation, aliases: t.data.aliases ?? [], notes: t.data.notes ?? "", archived: !!t.archived });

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

/** Two people with one name can't be told apart in a list or a balance. */
async function nameIsFree(io: Ledger, name: string | undefined, id?: string) {
  const same = (n: string) => n.trim().toLowerCase();
  const all = await person.list(io);
  const now = all.find((p) => p.id === id);
  if (name === undefined || (now && same(now.name) === same(name))) return;
  const other = all.find((p) => p.id !== id && same(p.name) === same(name));
  if (other) throw new Error(`There is already someone called ${other.name}${other.archived ? " (archived)" : ""}. Give this person another name.`);
}

export async function createPerson(io: Ledger, input: PersonInput): Promise<Person> {
  await nameIsFree(io, input.name);
  return person.create(io, input);
}

export async function updatePerson(io: Ledger, id: string, input: PersonInput): Promise<Person> {
  const p = (await withPeople(io, [id])).people.find((x) => x.id === id);
  await nameIsFree(io, input.name, id);
  // The names of someone merged into them stay with that one, for when they are split again.
  const theirs = new Set(p?.also?.flatMap((x) => [x.name, ...x.aliases]));
  await person.update(io, id, input.aliases ? { ...input, aliases: input.aliases.filter((a) => !theirs.has(a)) } : input);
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

/** Takes someone out of the person they were merged into: their own name and payments again. */
export async function splitPerson(io: Ledger, id: string): Promise<void> {
  const t = (await io.load()).things.find((x) => x.type === "person" && x.id === id);
  if (!t?.data.into) throw new Error("Nobody to split off.");
  const { into: _into, ...data } = t.data;
  await io.write([thingUpdate(id, { data })]);
}

const ORDER = ["me", "partner", "family", "friend", "other"];

/** Everyone you share money with: the people you told tally about first, then who the bank names. */
export async function listPeople(io: Ledger): Promise<Person[]> {
  const l = await io.load();
  return [...l.people, ...bankPeople(l).filter((p) => !notAPerson(p.name))].sort((a, b) => +a.archived - +b.archived || ORDER.indexOf(a.relation) - ORDER.indexOf(b.relation) || a.name.localeCompare(b.name));
}

// ---------- the joint account ----------

export interface JointMonth {
  month: string;
  you: number;
  partner: number;
  /** Top-ups tally can't tell who made (add the name or card to someone's bank names). */
  unknown: number;
  /** All spending from the joint account that month (your half counts in your totals). */
  spent: number;
}

export interface JointSplit {
  partnerId: string | null;
  months: JointMonth[];
  you: number;
  partner: number;
  unknown: number;
  spent: number;
  unknownRows: { id: string; date: string; name: string; amountHome: number }[];
}

/**
 * Who topped up the joint account: you, your partner, or not known. From the bank text of each
 * top-up; a top-up nobody is named for is yours when the same amount left one of your own
 * accounts within a day (each payment out counts once).
 */
export function jointSplit(rows: Txn[], people: Person[], ownOut: OwnOutflow[], accounts: AccountDef[]): JointSplit {
  const partners = people.filter((p) => p.relation === "partner");
  const by = topUpsBy(rows.filter((t) => isJoint(t.account, accounts) && (t.amountHome ?? 0) > 0 && isTransfer(t)), people, ownOut);
  const months = new Map<string, JointMonth>();
  const out: JointSplit = { partnerId: partners[0]?.id ?? null, months: [], you: 0, partner: 0, unknown: 0, spent: 0, unknownRows: [] };
  for (const t of rows) {
    if (!isJoint(t.account, accounts) || t.amountHome == null) continue;
    const m = months.get(t.date.slice(0, 7)) ?? months.set(t.date.slice(0, 7), { month: t.date.slice(0, 7), you: 0, partner: 0, unknown: 0, spent: 0 }).get(t.date.slice(0, 7))!;
    if (t.amountHome < 0) {
      if (t.kind === "Spend") m.spent -= t.amountHome;
      continue;
    }
    if (!isTransfer(t)) continue;
    const who = by.get(t.id);
    if (who === "me") m.you += t.amountHome;
    else if (who === "partner") m.partner += t.amountHome;
    else {
      m.unknown += t.amountHome;
      out.unknownRows.push({ id: t.id, date: t.date, name: t.name, amountHome: t.amountHome });
    }
  }
  out.months = [...months.values()].sort((a, b) => b.month.localeCompare(a.month)).map((m) => ({ ...m, you: r2(m.you), partner: r2(m.partner), unknown: r2(m.unknown), spent: r2(m.spent) }));
  for (const m of out.months) (out.you += m.you), (out.partner += m.partner), (out.unknown += m.unknown), (out.spent += m.spent);
  out.you = r2(out.you);
  out.partner = r2(out.partner);
  out.unknown = r2(out.unknown);
  out.spent = r2(out.spent);
  out.unknownRows.sort((a, b) => b.date.localeCompare(a.date));
  return out;
}

export async function loadJoint(io: Ledger, months = 12): Promise<JointSplit> {
  const since = new Date();
  since.setUTCMonth(since.getUTCMonth() - months + 1, 1);
  const from = since.toISOString().slice(0, 10);
  const l = await io.load();
  const accounts = accountsFrom(l.things);
  const joint = (a: string | null) => isJoint(a, accounts);
  const rows = l.rows.filter((t) => joint(t.account) && t.date >= from);
  const dayBefore = new Date(Date.parse(`${from}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  return jointSplit(rows, await listPeople(io), ownOutflows(l, dayBefore), accounts);
}
