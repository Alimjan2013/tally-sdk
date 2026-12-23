import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/core/db/client";
import { load, write } from "../src/core/db/core";
import { loadCore } from "../src/core/db/core-store";
import { neonStore } from "../src/core/db/neon-store";
import { freshen, ledgerStamp, readLedger, readView } from "../src/core/db/read-model";
import { postgresStore } from "../src/core/db/postgres-store";
import type { Core } from "../src/core/project";
import type { LedgerRow } from "../src/core/types";
import { ledgerRoutes } from "../src/worker/routes/ledger";
import { Hono } from "hono";
import { viewOf } from "../src/core/view";
import { testDb } from "./helpers/pglite";

// The database's answers are paid for by the byte: after a change only what changed is read, and it must be the same core.

const row = (importId: string, date: string, amount: number): LedgerRow => ({
  importId, account: "Everyday", date, name: `Shop ${importId}`, amount, currency: "EUR", amountHome: amount, fee: 0,
  bankType: "Card Payment", kind: "Spend", category: "Groceries", share: 1, needsReview: false,
});

let db: Awaited<ReturnType<typeof testDb>>;
let whole = 0;
/** An answer given an hour ago. */
let answered = "";
/** A new Db object, like each Worker request, that counts reads of every judgment. */
const next = (): Db => {
  const count = (text: string) => void (/from judgments order by/.test(text) && whole++);
  return { ...db, query: (t, p) => (count(t), db.query(t, p)), batch: (s) => (s.forEach((x) => count(x.text)), db.batch(s)) };
};
const sorted = (c: Core) => ({
  facts: [...c.facts].sort((a, b) => a.id.localeCompare(b.id)),
  // PGlite's clock ticks in milliseconds, so the order of judgments made together isn't fixed there.
  judgments: [...c.judgments].sort((a, b) => a.created.localeCompare(b.created) || a.id.localeCompare(b.id)),
  things: [...c.things].sort((a, b) => a.id.localeCompare(b.id)),
});
/** Everything written so far looks an hour old, so the overlap doesn't hide what must be found. */
const age = async () => {
  const extra = await db.query("insert into judgments (subject_type, subject_id, field, value, by) values ('fact', 'x', 'notes', 'null', 'you') returning id");
  await load(next());
  await db.root.query("alter table facts disable trigger facts_touch");
  await db.root.query("update facts set created_at = created_at - interval '1 hour', updated_at = updated_at - interval '1 hour'");
  await db.root.query("alter table facts enable trigger facts_touch");
  await db.root.query("update judgments set created_at = created_at - interval '1 hour', undone_at = undone_at - interval '1 hour'");
  await db.root.query("delete from judgments where id = $1", [extra[0].id]); // so the next load reads everything, with its new dates
};
const same = async () => {
  const l = await load(next());
  const read = await loadCore(db);
  expect(sorted(l.core)).toEqual(sorted(read));
  expect(l.rows).toEqual(viewOf(read).rows);
};

beforeEach(async () => {
  db = await testDb();
  await neonStore(next()).import([row("a", "2026-11-02", -10), row("b", "2026-11-20", -20.5), row("c", "2026-12-01", -5)]);
  const [first] = (await load(next())).rows;
  answered = (await neonStore(next()).rows.update(first!.id, { category: "Restaurants", share: 0.5 })).batch;
  await age();
  await load(next());
  whole = 0;
});

describe("reading only what changed", () => {
  it("an answer, an undo, an import, a changed and a removed thing give the same core as reading it all, without reading it all", async () => {
    const id = (await load(next())).rows[0]!.id;
    await neonStore(next()).rows.update(id, { category: "Hobby" });
    await same();
    await neonStore(next()).undo(answered);
    await same();
    expect((await load(next())).core.judgments.some((j) => j.batch === answered && j.undone)).toBe(true);
    await neonStore(next()).import([row("d", "2026-12-05", -7)]);
    await same();
    await db.query("update facts set amount = -6 where date = '2026-12-01'");
    await same();
    const event = await neonStore(next()).groups.create({ name: "Dinner" } as never);
    await same();
    await write(next(), [{ op: "removeThing", id: event.id }]);
    await same();
    expect(whole).toBe(0);
  });

  it("deleted rows are noticed, and then everything is read", async () => {
    const [f] = (await load(next())).core.facts;
    await db.root.query("delete from judgments where subject_id = $1", [f!.id]);
    await db.root.query("delete from facts where id = $1", [f!.id]);
    await same();
    expect(whole).toBe(1);
  });

  it("as many rows deleted as added is noticed too", async () => {
    const [f] = (await load(next())).core.facts;
    await db.root.query("delete from facts where id = $1", [f!.id]);
    await neonStore(next()).import([row("e", "2026-12-06", -8)]);
    await same();
  });

  it("a row committed late, dated before the newest one, is found", async () => {
    await neonStore(next()).import([row("f", "2026-12-07", -1)]);
    await load(next());
    await db.query("insert into judgments (subject_type, subject_id, field, value, by, created_at) values ('fact', $1, 'notes', '\"late\"', 'you', now() - interval '20 seconds')", [(await load(next())).rows[0]!.id]);
    await same();
    expect(whole).toBe(0);
  });

  it("a store on its own database (no Worker) keeps its last core as well", async () => {
    const store = postgresStore(next());
    const first = await store.load();
    expect(await store.load()).toBe(first);
    expect(whole).toBe(1);
    await store.apply([{ op: "judge", judgment: { of: first.facts[0]!.id, field: "notes", value: "x", by: "you" } }], first);
    expect(sorted(await store.load())).toEqual(sorted(await loadCore(db)));
    expect(whole).toBe(1);
  });
});

describe("a build others wait for", () => {
  it("is never made from a core that was loaded before the last write", async () => {
    const a = neonStore(next());
    const c = neonStore(next());
    const range = { from: "2026-01-01", to: "2026-12-31" };
    await freshen(a.db, a); // a holds this core
    await neonStore(next()).import([row("new", "2026-12-08", -3)]);
    const stamp = await ledgerStamp(c.db);
    // Like a warm-up that runs again on its old store while the app asks for the ledger.
    const warming = freshen(a.db, a);
    const names: string[][] = [];
    for (let i = 0; i < 40; i++) names.push((await readLedger(c.db, c, range, stamp)).rows.map((r) => r.name)), await new Promise((r) => setTimeout(r, 1));
    await warming;
    for (const n of names) expect(n).toContain("Shop new");
  });

  it("also for the saved lists, and for readers that join at once", async () => {
    const a = neonStore(next());
    const c = neonStore(next());
    await a.rows.list();
    await neonStore(next()).import([row("new", "2026-12-08", -3)]);
    const list = (s: typeof a) => readView(s.db, "names", "2026-12-22", async () => (await s.rows.list()).map((r) => r.name));
    const range = { from: "2026-01-01", to: "2026-12-31" };
    const stamp = await ledgerStamp(c.db);
    const [first, second, , ledger] = await Promise.all([list(a), list(c), freshen(a.db, a), new Promise((r) => setTimeout(r, 3)).then(() => readLedger(c.db, c, range, stamp))]);
    expect(first).toContain("Shop new");
    expect(second).toContain("Shop new");
    expect(ledger.rows.map((r) => r.name)).toContain("Shop new");
  });
});

describe("GET /api/ledger with the ETag you have", () => {
  const app = () => new Hono<any>().use("*", async (c, go) => { c.set("store", neonStore(next())); await go(); }).route("/", ledgerRoutes);
  const get = (have?: string, range = "from=2026-11&to=2026-12") => app().request(`/ledger?${range}`, { headers: have ? { "If-None-Match": have } : {} });

  it("is an empty 304 until something changes, and never for another range", async () => {
    const first = await get();
    const etag = first.headers.get("ETag")!;
    expect(first.headers.get("Cache-Control")).toContain("no-store");
    const { rows } = (await first.json()) as any;
    expect(rows).toHaveLength(3);
    const again = await get(etag);
    expect([again.status, await again.text()]).toEqual([304, ""]);
    expect((await get(etag, "from=2026-12&to=2026-12")).status).toBe(200);
    await neonStore(next()).rows.update(rows[0].id, { category: "Restaurants" });
    const changed = await get(etag);
    expect(changed.status).toBe(200);
    expect(((await changed.json()) as any).rows[0].category).toBe("Restaurants");
  });

  it("another user's tag is never yours", async () => {
    const other = (await db.root.query("insert into users (email, name, kind) values ('y@x.test', 'y', 'person') returning id::text"))[0].id;
    const asOther = new Hono<any>().use("*", async (c, go) => { c.set("store", neonStore(db.as(other))); await go(); }).route("/", ledgerRoutes);
    const r = await asOther.request("/ledger?from=2026-11&to=2026-12", { headers: { "If-None-Match": (await get()).headers.get("ETag")! } });
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).rows).toEqual([]);
  });
});
