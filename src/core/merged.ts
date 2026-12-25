/**
 * One person under several names. A person you say is someone else keeps their own thing, which points at the other
 * (`into`); everything said about them counts for that one while it does. Taking the pointer off splits them again,
 * with nothing lost.
 */
import type { Person } from "./people";
import type { Core, Thing } from "./project";

export const toPerson = (t: Thing): Person => ({ id: t.id, name: t.name, relation: t.data.relation, aliases: t.data.aliases ?? [], notes: t.data.notes ?? "", archived: t.archived });

/** Who each merged person is now: their id to the other's. */
function mergedInto(things: Thing[]): Map<string, string> {
  const people = new Map(things.filter((t) => t.type === "person").map((t) => [t.id, t]));
  const out = new Map<string, string>();
  for (const id of people.keys()) {
    const seen = new Set([id]);
    let now = id;
    for (let next = people.get(now)?.data.into; next && people.has(next) && !seen.has(next); next = people.get(now)?.data.into) seen.add((now = next));
    if (now !== id) out.set(id, now);
  }
  return out;
}

/** Your people, each once: the ones merged into someone are that person's `also`, and their bank names are theirs too. */
export function peopleOf(things: Thing[]): Person[] {
  const into = mergedInto(things);
  const all = things.filter((t) => t.type === "person").map(toPerson);
  return all.filter((p) => !into.has(p.id)).map((p) => {
    const also = all.filter((x) => into.get(x.id) === p.id);
    return also.length ? { ...p, aliases: [...new Set([...p.aliases, ...also.flatMap((x) => [x.name, ...x.aliases])])], also: also.map(({ id, name, aliases }) => ({ id, name, aliases })) } : p;
  });
}

/** What was said about a merged person, as said about who they are now. */
export function asMerged(core: Core): Core {
  const into = mergedInto(core.things);
  if (!into.size) return core;
  return {
    ...core,
    judgments: core.judgments.map((j) => {
      if (j.subjectType === "person" && into.has(j.subjectId)) return { ...j, subjectId: into.get(j.subjectId)! };
      const who = j.field === "place" && j.value?.personId;
      return who && into.has(who) ? { ...j, value: { ...j.value, personId: into.get(who)! } } : j;
    }),
  };
}
