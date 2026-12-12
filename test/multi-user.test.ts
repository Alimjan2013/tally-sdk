import { describe, expect, it } from "vitest";
import { testDb } from "./helpers/pglite";
import { DEMO_ID, OWNER_ID, type Db } from "../src/core/db/client";
import { neonStore } from "../src/core/db/neon-store";
import { addUser, prepareDemo, userIdForEmail } from "../src/core/users";

/** Tables that hold no user's data. */
const SHARED = ["users", "schema_migrations"];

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
    await owner.importRows([{ importId: "same-id", account: "Revolut", date: "2026-11-01", name: "K-Market", amount: -10, currency: "EUR", amountEur: -10, fee: 0, bankType: "Card", kind: "Spend", category: "Groceries & Food", share: 1, needsReview: false } as any]);
    const beaDb = db.as(bea);
    // The same bank row id can exist once per user.
    await neonStore(beaDb).importRows([{ importId: "same-id", account: "Revolut", date: "2026-11-02", name: "Lidl", amount: -20, currency: "EUR", amountEur: -20, fee: 0, bankType: "Card", kind: "Spend", category: "Groceries & Food", share: 1, needsReview: false } as any]);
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

  it("a sign-in is the owner until that email is added as a person of its own", async () => {
    const { root } = await testDb();
    expect(await userIdForEmail(root, "z@x.test")).toBe(OWNER_ID);
    const z = await addUser(root, "Z@X.test", "Zed");
    expect(z).toMatchObject({ email: "z@x.test", name: "Zed", kind: "person" });
    expect(await userIdForEmail(root, "z@x.test")).toBe(z.id);
    expect((await addUser(root, "z@x.test")).id).toBe(z.id);
    await expect(addUser(root, "nope")).rejects.toThrow(/email/);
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
    await prepareDemo(db.root, true);
    expect(await count(demo)).toBe(n);
    expect(await count(db)).toBe(0);
  });
});
