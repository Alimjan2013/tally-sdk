import { MAX_PARAMS, type Db } from "../sqlite/db";
import { fails, same, type Case } from "./check";

/** For a `Db`: `make` gives a new, empty database each time. */
export function dbContract(make: () => Db | Promise<Db>): Case[] {
  const over = (name: string, run: (db: Db) => Promise<void>): Case => ({ name: `db: ${name}`, run: async () => run(await make()) });
  return [
    over("gives rows back as plain objects, with text, numbers and null as they went in", async (db) => {
      await db.query("create table t (a text, b integer, c real, d text)");
      same(await db.query("insert into t values (?, ?, ?, ?)", ["Käsi 手", Number.MAX_SAFE_INTEGER, -12.34, null]), [], "a write that returns nothing");
      same(await db.query("select * from t"), [{ a: "Käsi 手", b: Number.MAX_SAFE_INTEGER, c: -12.34, d: null }], "what was written");
      same(await db.query("select a from t where b = ?", [1]), [], "no row");
    }),
    over("takes a query's `returning`", async (db) => {
      await db.query("create table t (id integer primary key autoincrement, a text)");
      same(await db.query("insert into t (a) values (?), (?) returning id", ["x", "y"]), [{ id: 1 }, { id: 2 }], "returning");
    }),
    over("a batch answers each statement in order, and later ones see what earlier ones did", async (db) => {
      const got = await db.batch([{ text: "create table t (n integer)" }, { text: "insert into t values (?) returning n", params: [2] }, { text: "select n from t" }]);
      same(got, [[], [{ n: 2 }], [{ n: 2 }]], "the answers");
      same(await db.batch([]), [], "an empty batch");
    }),
    over("a batch that fails has done nothing", async (db) => {
      await db.query("create table t (n integer unique)");
      await fails(() => db.batch([{ text: "insert into t values (1)" }, { text: "create table u (n integer)" }, { text: "insert into t values (1)" }]), "the second 1");
      same(await db.query("select * from t"), [], "the rows");
      same(await db.query("select name from sqlite_master where name = 'u'"), [], "the table");
      await db.batch([{ text: "insert into t values (3)" }]);
      same(await db.query("select * from t"), [{ n: 3 }], "a batch after it");
    }),
    over("batches at the same time don't mix", async (db) => {
      await db.batch([{ text: "create table t (n integer)" }, { text: "insert into t values (0)" }]);
      await Promise.all(Array.from({ length: 10 }, () => db.batch([{ text: "update t set n = n + 1" }, { text: "select n from t" }])));
      same(await db.query("select n from t"), [{ n: 10 }], "ten times one more");
    }),
    over("refuses a row that refers to one that isn't there", async (db) => {
      await db.batch([{ text: "create table a (id text primary key)" }, { text: "create table b (a text references a (id))" }]);
      await fails(() => db.query("insert into b values ('nobody')"), "a foreign key");
    }),
    over(`takes ${MAX_PARAMS} parameters, and has JSON and upsert`, async (db) => {
      const many = Array.from({ length: MAX_PARAMS }, (_, i) => i);
      same(await db.query(`select count(*) as n from (values ${many.map(() => "(?)").join(", ")})`, many), [{ n: MAX_PARAMS }], "the parameters");
      await db.query("create table t (k text primary key, v text)");
      for (const v of ["1", "2"]) await db.query("insert into t values ('k', ?) on conflict (k) do update set v = excluded.v", [`{"n": ${v}}`]);
      same(await db.query("select json_extract(v, '$.n') as n from t"), [{ n: 2 }], "the last one");
    }),
  ];
}
