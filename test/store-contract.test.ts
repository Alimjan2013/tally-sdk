import { describe, expect, it } from "vitest";
import { createTally } from "../src/index";
import { postgresStore } from "../src/core/db/postgres-store";
import { project, type Core } from "../src/core/project";
import { memoryStore, type Change, type Store } from "../src/core/store";
import { testDb } from "./helpers/pglite";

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

// Postgres orders judgments by clock time, which can tie inside one transaction; the order isn't part of the contract.
const byJson = (a: unknown, b: unknown) => JSON.stringify(a).localeCompare(JSON.stringify(b));

/** The core without what each store makes itself (made ids, clock times). */
function comparable(c: Core) {
  return {
    facts: c.facts.map(({ created, ...f }) => f),
    judgments: c.judgments.map(({ id, created, undone, ...j }) => ({ ...j, id: id === J1 ? id : "made", undone: !!undone })).sort(byJson),
    things: c.things.map(({ id, ...t }) => ({ ...t, id: id === T1 ? id : "made" })).sort((a, b) => `${a.type}${a.key}`.localeCompare(`${b.type}${b.key}`)),
  };
}

describe("store contract: memory and Postgres agree", () => {
  it("after every step, both load the same core and project the same rows", async () => {
    const stores: Store[] = [memoryStore(), postgresStore(await testDb({ empty: true }))];
    for (const changes of steps) {
      for (const s of stores) await s.apply(changes);
      const [mem, pg] = await Promise.all(stores.map((s) => s.load()));
      expect(comparable(mem!)).toEqual(comparable(pg!));
      expect(project(mem!).rows).toEqual(project(pg!).rows);
    }
    const last = await stores[0]!.load();
    expect(last.things.map((t) => t.name)).toEqual(["Food"]);
    expect(project(last).rows.find((r) => r.id === F1)?.category).toBe("Restaurants");
  });

  it("a failing change leaves the store as it was", async () => {
    for (const s of [memoryStore(), postgresStore(await testDb({ empty: true }))]) {
      await s.apply(steps[0]!);
      const before = await s.load();
      await expect(s.apply([{ op: "judge", judgment: { of: F1, field: "kind", value: "Move", by: "you" } }, steps[0]![2]!])).rejects.toThrow();
      expect(comparable(await s.load())).toEqual(comparable(before));
    }
  });
});

it("memoryStore: one write has one time, so lines saved together keep their order", async () => {
  let tick = 0;
  const store = memoryStore({}, { now: () => new Date(Date.UTC(2026, 0, 1) + tick++) });
  const tally = createTally({ store });
  await tally.tell({ accounts: [{ name: "Main" }] });
  await tally.import(["a", "b", "c"].map((id) => ({ importId: id, account: "Main", date: "2026-11-05", name: id, amount: -1, currency: "", fee: 0, bankType: "" })));
  expect((await tally.rows.list()).map((r) => r.name)).toEqual(["a", "b", "c"]);
});
