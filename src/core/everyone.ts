/**
 * The one list of people: everyone you told tally about and everyone the bank names beside your money. A name only the
 * bank gave has an id too, so every screen can use them alike; the person is written down the first time you say
 * something about them (`withPeople`).
 */
import type { Person } from "./people";
import { namesOf } from "./mask";
import { NOBODY, readLines } from "./places/read";
import { thingInsert, type Ledger, type Loaded } from "./view";

/** A shop, a company, a payment app or a school: the bank's "person" for a refund or a red packet, but nobody you know. */
const NOT_A_PERSON = /公司|商家|商户|平台|大学|学院|学校|医院|超市|商店|餐厅|饭店|酒店|旗舰|专营|店$|店\s|红包|提现|补偿|订单|(?<!\p{L})(?:oy|oyj|ab|ltd|llc|inc|gmbh|s\.?l|s\.?a|as|aps|university|bank|mobilepay|paypal|app)(?!\p{L})/iu;
export const notAPerson = (name: string) => NOT_A_PERSON.test(name);

const PRIME = (1 << 24) + 0x193;

/** The same id for the same name, for as long as this ledger exists: it hangs on the first line it ever had. */
function idFor(name: string, ledger: string): string {
  const hex = [1, 2, 3, 4].map((n) => {
    let h = 0x811c9dc5 ^ n;
    for (const c of `${n}${ledger}${name}`) h = Math.imul(h ^ c.codePointAt(0)!, PRIME) ^ (h >>> 15);
    return (h >>> 0).toString(16).padStart(8, "0");
  }).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const lists = new WeakMap<Loaded, Person[]>();

/** The names only the bank gives. */
export function bankPeople(l: Loaded): Person[] {
  const known = lists.get(l);
  if (known) return known;
  const told = new Set(l.people.map((p) => p.name));
  const names = new Set(readLines(l).flatMap((x) => [x.who, ...x.parts.map((p) => (p.place.in === "with" ? p.place.who : undefined))]).filter((n): n is string => !!n && n !== NOBODY && !told.has(n)));
  let first = l.core.facts[0];
  for (const f of l.core.facts) if (f.created < first!.created || (f.created === first!.created && f.id < first!.id)) first = f;
  const out = [...names].map((name): Person => ({ id: idFor(name, first?.id ?? ""), name, relation: "other", aliases: [name], notes: "", archived: false }));
  lists.set(l, out);
  return out;
}

/** The ledger with these people written down, so something can be said about them. An id nobody has stays unknown. */
export async function withPeople(io: Ledger, ids: string[]): Promise<Loaded> {
  const l = await io.load();
  if (ids.every((id) => l.people.some((p) => p.id === id))) return l;
  const found = bankPeople(l).filter((p) => ids.includes(p.id));
  if (!found.length) return l;
  await io.write(found.map(({ id, name, relation, aliases, notes }) => thingInsert({ id, type: "person", name, data: { relation, aliases, notes } })));
  return io.load();
}

/** Every name to keep out of what a model reads. */
export const privateNames = (l: Loaded) => namesOf([...l.people, ...bankPeople(l).filter((p) => !notAPerson(p.name))]);
