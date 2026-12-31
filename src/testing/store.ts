import { project, type Core } from "../core/project";
import { Changed, memoryStore, type Change, type Store } from "../core/store";
import { fails, same, type Case } from "./check";

// The same changes, applied to both stores, must load as the same core (and so project to the same rows).
const F1 = "11111111-1111-4111-8111-111111111111";
const F2 = "22222222-2222-4222-8222-222222222222";
const T1 = "33333333-3333-4333-8333-333333333333";
const B1 = "44444444-4444-4444-8444-444444444444";
const J1 = "55555555-5555-4555-8555-555555555555";

const steps: Change[][] = [
  [
    { op: "putThing", thing: { id: T1, type: "account", key: "main", name: "Main card", data: { kind: "bank" } } },
    { op: "putThing", thing: { type: "category", key: "groceries", name: "Groceries" } },
    { op: "addFact", fact: { id: F1, type: "bank", source: "import", externalId: "x-1", account: "Main card", date: "2026-11-03", amount: -12.5, currency: "EUR", data: { text: "Corner shop" } } },
    { op: "addFact", fact: { id: F2, type: "bank", source: "import", account: "Main card", date: "2026-11-04", amount: 2000, currency: "EUR" } },
  ],
  [
    { op: "judge", judgment: { of: F1, field: "kind", value: "Spend", by: "rule", batch: B1, reason: "rule: shop" } },
    { op: "judge", judgment: { of: F1, field: "category", value: "Groceries", by: "rule", batch: B1, confidence: 0.81234 } },
    { op: "judge", judgment: { id: J1, of: F2, field: "kind", value: "Earn", by: "you" } },
    { op: "judge", judgment: { of: F2, field: "category", value: "Salary", by: "model", proposed: true } },
  ],
  [
    { op: "judge", judgment: { of: F1, field: "category", value: "Restaurants", by: "you" } },
    { op: "undoBatch", batch: B1 },
    { op: "setFact", id: F2, set: { externalId: "x-2", amount: 2100, data: { note: "corrected" } } },
    { op: "putThing", thing: { type: "category", key: "groceries", name: "Food", data: { everyday: true } } },
    { op: "setThing", id: T1, set: { archived: true } },
  ],
  [{ op: "undoJudgment", id: J1 }, { op: "removeThing", id: T1 }],
];

const byJson = (a: unknown, b: unknown) => JSON.stringify(a).localeCompare(JSON.stringify(b));

/** The core without what each store makes itself (made ids, clock times). */
function comparable(c: Core) {
  return {
    facts: c.facts.map(({ created, ...f }) => f),
    judgments: c.judgments.map(({ id, created, undone, ...j }) => ({ ...j, id: id === J1 ? id : "made", undone: !!undone })).sort(byJson),
    things: c.things.map(({ id, ...t }) => ({ ...t, id: id === T1 ? id : "made" })).sort((a, b) => `${a.type}${a.key}`.localeCompare(`${b.type}${b.key}`)),
  };
}

/** For a `Store` of your own: `make` gives a new, empty one each time. It has to load the same core as `memoryStore`. */
export function storeContract(make: () => Store | Promise<Store>): Case[] {
  return [
    {
      name: "store: after every step it loads the same core, and so the same rows, as memoryStore",
      async run() {
        const [mine, memory] = [await make(), memoryStore()];
        for (const [i, changes] of steps.entries()) {
          for (const s of [mine, memory]) await s.apply(changes);
          const [got, want] = [await mine.load(), await memory.load()];
          same(comparable(got), comparable(want), `the core after step ${i + 1}`);
          same(project(got).rows, project(want).rows, `the rows after step ${i + 1}`);
        }
        const last = await mine.load();
        same(last.things.map((t) => t.name), ["Food"], "the things");
        same(project(last).rows.find((r) => r.id === F1)?.category, "Restaurants", "your own answer stays");
      },
    },
    {
      name: "store: a change that fails leaves it as it was",
      async run() {
        const s = await make();
        await s.apply(steps[0]!);
        const before = comparable(await s.load());
        await fails(() => s.apply([{ op: "judge", judgment: { of: F1, field: "kind", value: "Move", by: "you" } }, steps[0]![2]!]), "a payment that is there already");
        same(comparable(await s.load()), before, "the core");
      },
    },
    {
      name: "store: changes worked out on an older core are refused when someone wrote meanwhile",
      async run() {
        const s = await make();
        await s.apply(steps[0]!);
        const seen = await s.load();
        const next = await s.apply(steps[1]!, seen);
        const refused = await s.apply(steps[2]!, seen).then(() => null, (e) => e);
        if (!(refused instanceof Changed)) throw new Error(`expected Changed, got ${refused}`);
        same((await s.load()).judgments.length, 4, "nothing was saved");
        await s.apply(steps[2]!, next ?? undefined);
        same((await s.load()).things.map((t) => t.archived), [true, false], "what an apply returned is good for the next one");
      },
    },
  ];
}
