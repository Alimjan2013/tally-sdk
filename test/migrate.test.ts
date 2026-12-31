import { describe, expect, it } from "vitest";
import { migrate, stepsIn } from "../src/sqlite/migrate";
import { EVENT, LEDGER } from "../src/sqlite/schema";
import { openSqlite } from "../src/sqlite";
import { emptyDb } from "./helpers/db";

describe("migrate", () => {
  it.each([["ledger", LEDGER], ["event", EVENT]] as const)("builds a %s from nothing, then does nothing the second time", async (_, schema) => {
    const db = emptyDb();
    expect(await stepsIn(db)).toBeNull();
    await migrate(db, schema);
    expect(await stepsIn(db)).toBe(schema.length);
    const tables = async () => db.query("select name, sql from sqlite_master order by name");
    const before = await tables();
    await migrate(db, schema);
    expect(await tables()).toEqual(before);
  });

  it("a later version's step is added once, and what was there stays", async () => {
    const db = emptyDb();
    const store = await openSqlite(db);
    await store.apply([{ op: "putThing", thing: { type: "person", name: "Robin" } }]);
    await migrate(db, [...LEDGER, ["create table later_idea (id text primary key)"]]);
    await migrate(db, [...LEDGER, ["create table later_idea (id text primary key)"]]);
    expect((await store.load()).things.map((t) => t.name)).toEqual(["Robin"]);
    expect(await stepsIn(db)).toBe(LEDGER.length + 1);
  });

  it("a step that fails changes nothing, and a database from a newer version is left alone", async () => {
    const db = emptyDb();
    await migrate(db, LEDGER);
    await expect(migrate(db, [...LEDGER, ["create table half (id text)", "create table nonsense ("]])).rejects.toThrow();
    expect(await db.query("select name from sqlite_master where name = 'half'")).toEqual([]);
    await migrate(db, [...LEDGER, ["create table later_idea (id text primary key)"]]);
    await expect(migrate(db, LEDGER)).rejects.toThrow(/newer/);
  });
});
