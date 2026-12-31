/**
 * The Durable Object around one ledger or one shared event: its database, its alarm, and what an operator can do with it.
 * Only `fetch` answers requests. The other methods can be called by your own Worker's code and by nobody else.
 */
import { DurableObject } from "cloudflare:workers";
import type { Files, Host, Platform, Unit } from "../server/platform";
import { loadBackup } from "../sqlite/backup";
import { migrate, stepsIn } from "../sqlite/migrate";
import type { Schema } from "../sqlite/schema";
import { durableDb } from "./db";

/** When a wake fails: Cloudflare itself tries six times within minutes and then never again, so we ask for the next one ourselves. */
const AGAIN = 15 * 60_000;
/** Where Cloudflare can take this database back to, from just before its tables last changed. */
const BEFORE_UPGRADE = "before-upgrade";

export interface Kind<E> {
  schema: Schema;
  host(env: E): Host;
  files(env: E): Files | undefined;
  make(id: string, platform: Platform, env: E): Unit;
}

const RESTORED = "tally: restored, undo with ";

/** What your own Worker's code can call on the object, besides `fetch`. */
export interface Operator extends Rpc.DurableObjectBranded {
  fetch(req: Request): Promise<Response>;
  state(): Promise<{ steps: number | null; bytes: number; wakesAt: number | null; beforeUpgrade: { bookmark: string | null; steps: number; at: string } | null }>;
  goBack(to: Date | string): Promise<never>;
  wakeNow(): Promise<void>;
  loadBackup(text: string, o?: { replace?: boolean }): Promise<{ id: string; at: string; rows: number; undo: string | null }>;
}

export function tallyObject<E>(kind: Kind<E>): new (ctx: DurableObjectState, env: E) => DurableObject<E> & Operator {
  return class TallyObject extends DurableObject<E> {
    #db = durableDb(this.ctx.storage);
    #unit?: Unit;

    constructor(ctx: DurableObjectState, env: E) {
      super(ctx, env);
      // Nobody gets in before the tables are up to date. A database without any stays empty: this may be an id someone made up.
      void ctx.blockConcurrencyWhile(async () => {
        const steps = await stepsIn(this.#db);
        if (steps === null || steps === kind.schema.length) return;
        // There is none on your own computer, where Cloudflare keeps no history.
        const bookmark = await ctx.storage.getCurrentBookmark().catch(() => null);
        if (await migrate(this.#db, kind.schema)) ctx.storage.kv.put(BEFORE_UPGRADE, { bookmark, steps, at: new Date().toISOString() });
      });
    }

    get #id(): string {
      const id = this.ctx.id.name;
      if (!id) throw new Error("A ledger is opened by its name: use objectOf or durableHost.");
      return id;
    }

    get #running(): Unit {
      return (this.#unit ??= kind.make(
        this.#id,
        {
          db: this.#db,
          host: kind.host(this.env),
          files: kind.files(this.env),
          later: (work) => this.ctx.waitUntil(work),
          wakeAt: (at) => (at ? this.ctx.storage.setAlarm(at) : this.ctx.storage.deleteAlarm()),
        },
        this.env,
      ));
    }

    override fetch(req: Request): Promise<Response> {
      return this.#running.fetch(req);
    }

    override async alarm(): Promise<void> {
      try {
        await this.#running.wake();
      } catch (e) {
        console.error("wake failed", this.ctx.id.name, e);
        const again = Date.now() + AGAIN;
        const next = await this.ctx.storage.getAlarm();
        if (next === null || next > again) await this.ctx.storage.setAlarm(again);
      }
    }

    /** How big it is, when it wakes next, and the point from before its last upgrade. */
    async state() {
      const steps = await stepsIn(this.#db);
      return {
        steps,
        bytes: this.ctx.storage.sql.databaseSize,
        wakesAt: await this.ctx.storage.getAlarm(),
        // Asking makes Cloudflare's own table for it, so not in a database that has none.
        beforeUpgrade: (steps !== null && this.ctx.storage.kv.get<{ bookmark: string | null; steps: number; at: string }>(BEFORE_UPGRADE)) || null,
      };
    }

    /**
     * Takes the whole database back to a moment in the last 30 days, or to a bookmark, by restarting the object: this call
     * itself always fails with that restart, so go through `restore` below. Returns nothing; `undo` in its message is the way back.
     */
    async goBack(to: Date | string): Promise<never> {
      const bookmark = typeof to === "string" ? to : await this.ctx.storage.getBookmarkForTime(to);
      const undo = await this.ctx.storage.onNextSessionRestoreBookmark(bookmark);
      this.ctx.abort(`${RESTORED}${undo}`);
      throw new Error("unreachable");
    }

    /** Has the alarm go off now, which works out what is due and when to wake next. */
    async wakeNow(): Promise<void> {
      if ((await stepsIn(this.#db)) !== null) await this.ctx.storage.setAlarm(Date.now());
    }

    /** Puts in a backup (backup.ts). What was here stays reachable through the bookmark it returns. */
    async loadBackup(text: string, o: { replace?: boolean } = {}) {
      const undo = await this.ctx.storage.getCurrentBookmark().catch(() => null);
      const done = await loadBackup(this.#db, kind.schema, text, o);
      // What the old one had in memory is about other books.
      this.#unit = undefined;
      await this.wakeNow();
      return { ...done, undo };
    }
  };
}

/** Takes one ledger or event back to a moment in the last 30 days (or to a bookmark). Returns the bookmark that undoes it. */
export async function restore(object: () => DurableObjectStub<Operator>, to: Date | string): Promise<string> {
  let undo: string | undefined;
  try {
    await object().goBack(to);
  } catch (e) {
    undo = (e as Error).message?.split(RESTORED)[1];
    if (!undo) throw e;
  }
  // The restarted object: its alarm may be from the time before, so let it work out what is due.
  await object().wakeNow();
  return undo!;
}
