/**
 * Everything tally keeps, in one folder on this computer:
 *
 *   ledgers/<id>.sqlite   one per person
 *   events/<id>.sqlite    one per shared event
 *   files/                photos, emails and backups
 *   host.sqlite           when to wake which, and the lock: one process has the folder open
 */
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Store } from "../core/store";
import type { Files, Host, Platform, Unit, UnitOptions } from "../server/platform";
import { openSqlite } from "../sqlite";
import type { Db } from "../sqlite/db";
import { nodeDb } from "./db";
import { folderFiles } from "./files";
import { fileName, nameOf } from "./names";
import { timers, type Timers } from "./timers";

export type Kind = "ledger" | "event";
/** What `createLedger` and `createEvent` (../server) are. */
export type MakeUnit = (id: string, platform: Platform, options: UnitOptions) => Unit;

export interface Folder {
  /**
   * The store of one person's ledger, for `createTally` in your own process. An id seen for the first time gets a new,
   * empty one: pass only an id that comes from a checked sign-in.
   */
  store(id: string): Promise<Store>;
  /** The id of every ledger there is. */
  ledgers(): string[];
  files: Files;
  /** Runs the ledgers and events behind `createFront`, and wakes them when they asked to be. Once per folder. */
  host(make: Record<Kind, MakeUnit>, options: UnitOptions): Host;
  /** Waits for what is still being done and lets go of the folder. */
  close(): Promise<void>;
}

/** Databases open at a time; the one not used for the longest is closed, and opened again when it is needed. */
const OPEN = 50;

export function openFolder(path: string): Folder {
  for (const kind of ["ledgers", "events"]) mkdirSync(join(path, kind), { recursive: true });
  const own = lock(join(path, "host.sqlite"));
  const open = new Map<string, { sqlite: DatabaseSync; db: Db }>();
  const units = new Map<string, Unit>();
  const stores = new Map<string, Promise<Store>>();
  const busy = new Set<Promise<unknown>>();
  let clock: Timers | undefined;
  let closed = false;

  const fileOf = (kind: Kind, id: string) => join(path, `${kind}s`, `${fileName(id)}.sqlite`);

  function shut(file: string) {
    open.get(file)?.sqlite.close();
    open.delete(file);
  }

  /** `nodeDb` does its work before it returns, so between two calls any database can be closed. */
  function dbOf(file: string): Db {
    const using = <T>(run: (db: Db) => Promise<T>): Promise<T> => {
      if (closed) throw new Error("This folder was closed.");
      let it = open.get(file);
      if (!it) {
        const sqlite = new DatabaseSync(file, { timeout: 5000 });
        it = { sqlite, db: nodeDb(sqlite) };
      }
      open.delete(file);
      open.set(file, it);
      const out = run(it.db);
      // Looking into one that isn't there makes an empty file. An id someone made up must leave nothing behind.
      if (!existsSync(file) || !statSync(file).size) {
        shut(file);
        rmSync(file, { force: true });
      }
      if (open.size > OPEN) shut(open.keys().next().value!);
      return out;
    };
    return { query: async (text, params) => using((db) => db.query(text, params)), batch: async (statements) => using((db) => db.batch(statements)) };
  }

  function later(work: Promise<unknown>) {
    const done = work.catch((e) => console.error("tally: work after an answer failed", e)).finally(() => busy.delete(done));
    busy.add(done);
  }

  const files = folderFiles(join(path, "files"));

  return {
    files,
    store(id) {
      const file = fileOf("ledger", id);
      let store = stores.get(file);
      if (!store) {
        store = openSqlite(dbOf(file));
        stores.set(file, store);
        store.catch(() => stores.delete(file));
      }
      return store;
    },
    ledgers: () => readdirSync(join(path, "ledgers")).filter((f) => f.endsWith(".sqlite")).map((f) => nameOf(f.slice(0, -".sqlite".length))).filter((id) => id !== null),
    host(make, options) {
      if (clock) throw new Error("This folder has a host already.");
      const use = async <T>(kind: Kind, id: string, run: (unit: Unit) => Promise<T>): Promise<T> => {
        const file = fileOf(kind, id);
        const name = `${kind}/${id}`;
        let unit = units.get(name);
        if (!unit) units.set(name, (unit = make[kind](id, { db: dbOf(file), host, files, later, wakeAt: async (at) => clock!.set(name, at) }, options)));
        const work = run(unit);
        later(work.then(() => {}, () => {}));
        try {
          return await work;
        } finally {
          if (!existsSync(file)) units.delete(name);
        }
      };
      const remote = (kind: Kind) => (id: string) => ({ fetch: (req: Request) => use(kind, id, (unit) => unit.fetch(req)) });
      const host: Host = { ledger: remote("ledger"), event: remote("event") };
      clock = timers(own, (name) => {
        const cut = name.indexOf("/");
        return use(name.slice(0, cut) as Kind, name.slice(cut + 1), (unit) => unit.wake());
      }, options.now && (() => options.now!().getTime()));
      return host;
    },
    async close() {
      clock?.stop();
      while (busy.size) await Promise.all(busy);
      closed = true;
      for (const file of [...open.keys()]) shut(file);
      own.close();
    },
  };
}

/** Holds this database for itself until the process ends, however it ends. */
function lock(file: string): DatabaseSync {
  const own = new DatabaseSync(file);
  try {
    // In this mode the lock that a write takes is never given back.
    own.exec("pragma locking_mode = exclusive; begin exclusive; create table if not exists folder (version integer); commit");
    return own;
  } catch (e) {
    own.close();
    if (/locked/.test((e as Error).message)) throw new Error(`Another process has this folder open: ${file}. Stop it first.`);
    throw e;
  }
}
