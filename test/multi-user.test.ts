import { describe, expect, it } from "vitest";
import { testDb } from "./helpers/pglite";
import { DEMO_ID, OWNER_ID, type Db } from "../src/core/db/client";
import { neonStore } from "../src/core/db/neon-store";
import { countedFetch } from "../src/core/db/ai-calls";
import { addUser, findUser, prepareDemo, userForLogin } from "../src/core/users";

/** Tables that hold no user's data. */
const SHARED = ["users", "user_logins", "schema_migrations"];

describe("every data table belongs to a user (migration 0008_users)", () => {
  it("has owner_id, row-level security and the owner_only policy, and tally_user may use it", async () => {
    const { root } = await testDb();
    const tables = (await root.query("select tablename from pg_tables where schemaname = 'public' order by 1")).map((r) => r.tablename as string).filter((t) => !SHARED.includes(t));
    expect(tables).toEqual(expect.arrayContaining(["facts", "judgments", "things"]));
    for (const t of tables) {
      const [col] = await root.query("select is_nullable from information_schema.columns where table_name = $1 and column_name = 'owner_id'", [t]);
      expect(col, `${t}.owner_id`).toEqual({ is_nullable: "NO" });
      const [rls] = await root.query("select relrowsecurity from pg_class where relname = $1 and relnamespace = 'public'::regnamespace", [t]);
      expect(rls.relrowsecurity, `${t} row-level security`).toBe(true);
      const [pol] = await root.query("select count(*)::int n from pg_policies where tablename = $1 and policyname = 'owner_only'", [t]);
      expect(pol.n, `${t} policy`).toBe(1);
      const [grant] = await root.query("select has_table_privilege('tally_user', $1, 'select, insert, update, delete') ok", [t]);
      expect(grant.ok, `${t} grant`).toBe(true);
    }
  });

  it("a user can't see, change or delete another user's rows, even with no where clause", async () => {
    const db = await testDb();
    const bea = (await addUser(db.root, "bea@x.test")).id;
    const owner = neonStore(db);
    await owner.import([{ importId: "same-id", account: "Everyday", date: "2026-11-01", name: "K-Market", amount: -10, currency: "EUR", amountHome: -10, fee: 0, bankType: "Card", kind: "Spend", category: "Groceries", share: 1, needsReview: false } as any]);
    const beaDb = db.as(bea);
    // The same bank row id can exist once per user.
    await neonStore(beaDb).import([{ importId: "same-id", account: "Everyday", date: "2026-11-02", name: "Lidl", amount: -20, currency: "EUR", amountHome: -20, fee: 0, bankType: "Card", kind: "Spend", category: "Groceries", share: 1, needsReview: false } as any]);
    const names = (d: typeof db | typeof beaDb) => d.query("select data ->> 'bankText' as name from facts where type = 'bank'").then((r) => r.map((x) => x.name));
    expect(await names(beaDb)).toEqual(["Lidl"]);
    expect(await names(db)).toEqual(["K-Market"]);
    await beaDb.query("update facts set data = '{}'");
    await beaDb.query("delete from judgments");
    await beaDb.query("delete from facts");
    expect(await names(db)).toEqual(["K-Market"]);
    expect((await db.query("select count(*)::int n from judgments"))[0].n).toBeGreaterThan(0);
    // Writing a row for someone else is refused.
    await expect(beaDb.query("insert into things (type, name, owner_id) values ('person', 'x', $1)", [OWNER_ID])).rejects.toThrow(/row-level security/);
    // No user set: nothing at all.
    const [, rows] = await db.root.batch([{ text: "set local role tally_user" }, { text: "select count(*)::int n from facts" }]);
    expect(rows).toEqual([{ n: 0 }]);
  });

  it("a sign-in opens one user's data: its own from the first time, never by an email anyone can type", async () => {
    const { root } = await testDb();
    const at = "z@x.test";
    const added = await addUser(root, "Z@X.test", "Zed");
    expect(added).toMatchObject({ email: at, name: "Zed", kind: "person" });
    await expect(addUser(root, "nope")).rejects.toThrow(/email/);
    // An address nobody checked opens nothing: not the person added with it, not the first user.
    const claimed = await userForLogin(root, { id: "claims-z", email: at, emailVerified: false });
    expect([OWNER_ID, DEMO_ID, added.id]).not.toContain(claimed);
    // Checked, it opens the person added with it, once; a second account with that address is someone new.
    expect(await userForLogin(root, { id: "real-z", email: "Z@x.test", emailVerified: true })).toBe(added.id);
    expect(await userForLogin(root, { id: "real-z", email: "moved@x.test", emailVerified: true })).toBe(added.id);
    const later = await userForLogin(root, { id: "z-again", email: at, emailVerified: true });
    expect([OWNER_ID, DEMO_ID, added.id, claimed]).not.toContain(later);
    expect(await findUser(root, at)).toBe(added.id);
    await expect(userForLogin(root, { id: " " })).rejects.toThrow("needs an id");
  });

  it("an email counts for incoming mail once it is checked, also when that happens later", async () => {
    const { root } = await testDb();
    const id = await userForLogin(root, { id: "a1", email: "robin@x.test" });
    expect(await findUser(root, "robin@x.test")).toBeNull();
    await userForLogin(root, { id: "a1", email: "robin@x.test", emailVerified: true });
    expect(await findUser(root, "robin@x.test")).toBe(id);
  });

  it("a first screen that asks for many things at once makes one user", async () => {
    const { root } = await testDb();
    const ids = await Promise.all(Array.from({ length: 8 }, () => userForLogin(root, { id: "a1", email: "robin@x.test", emailVerified: true })));
    expect(new Set(ids).size).toBe(1);
    expect((await root.query("select count(*)::int n from users where kind = 'person'"))[0].n).toBe(1);
  });

  it("AI calls have a daily allowance per user and one for everyone, which a user can't reset", async () => {
    const db = await testDb();
    const bea = db.as((await addUser(db.root, "bea@x.test")).id);
    const f = (async () => new Response("answer")) as unknown as typeof fetch;
    const call = async (d: Db) => (await countedFetch(d, { AI_CALLS_PER_DAY: "2", AI_CALLS_PER_DAY_TOTAL: "3" }, f)("https://ai.test")).status;
    expect([await call(bea), await call(bea), await call(bea)]).toEqual([200, 200, 429]);
    const zed = db.as(await userForLogin(db.root, { id: "a2" }));
    expect([await call(zed), await call(zed)]).toEqual([200, 429]); // the third of everyone's three
    expect([await call(db), await call(db), await call(db)]).toEqual([200, 200, 429]); // the first user's own allowance is still whole
    await expect(bea.query("update ai_calls set n = 0")).rejects.toThrow(/permission denied/);
    expect(await bea.query("select n from ai_calls")).toEqual([{ n: 2 }]);
  });

  it("the demo user is seeded once and reset to the same rows", async () => {
    const db = await testDb();
    const first = await prepareDemo(db.root);
    expect(first.seeded?.rows).toBeGreaterThan(50);
    expect((await prepareDemo(db.root)).seeded).toBeNull();
    const demo = db.as(DEMO_ID);
    const count = (d: Db) => d.query("select count(*)::int n from facts").then((r) => r[0].n);
    const n = await count(demo);
    await demo.query("delete from facts where amount < 0");
    expect((await prepareDemo(db.root, true, 20)).seeded).toBeNull(); // made less than 20 hours ago: left as it is
    await prepareDemo(db.root, true);
    expect(await count(demo)).toBe(n);
    expect(await count(db)).toBe(0);
  });
});
