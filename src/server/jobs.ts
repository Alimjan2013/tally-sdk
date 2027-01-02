/**
 * What a ledger does by itself, at set times of the day (UTC). When each is due is in its own database, so an alarm that
 * comes twice, too late or not at all loses nothing: `runDue` does what is due, and `planned` says when to wake it next.
 */
import { JOB } from "../core/alerts";
import { ebReady } from "../core/bank/enable-banking";
import { recordJob } from "../sqlite/alerts";
import { saveBackup } from "../sqlite/backup";
import { marks, type Db } from "../sqlite/db";
import type { LedgerCtx } from "./context";
import { checksNow, pipelineNow, syncNow } from "./ingest";
import { DEMO } from "./platform";

interface Time {
  hour: number;
}

/** The next of these times after a moment. Each ledger has a minute of its own, so not all of them call the banks at once. */
export function nextOf(times: Time[], id: string, after: Date): Date {
  const minute = [...id].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 60, 7);
  const next = times.map(({ hour }) => {
    const at = new Date(after);
    at.setUTCHours(hour, minute, 0, 0);
    if (at <= after) at.setUTCDate(at.getUTCDate() + 1);
    return at.getTime();
  });
  return new Date(Math.min(...next));
}

interface Job {
  at: Time[];
  /** Whether this ledger has it at all. */
  has(ctx: LedgerCtx): boolean;
  run(ctx: LedgerCtx): Promise<unknown>;
}

/** Runs one part of a job. A failure is an alert in the Inbox, which goes with the next success, and the next part still runs. */
const part = (ctx: LedgerCtx, name: string, run: () => Promise<unknown>) => recordJob(ctx.store.db, name, run).then((r) => console.log(name, ctx.id, JSON.stringify(r)), (e) => console.error(name, "failed", ctx.id, e));

const JOBS: Record<string, Job> = {
  // The banks, then the whole pipeline once: documents keep matching for weeks, and repeating payments are checked also on days with no new lines.
  books: {
    at: [{ hour: 4 }, { hour: 16 }],
    has: (ctx) => ctx.id !== DEMO,
    async run(ctx) {
      const before = await ctx.store.store.load();
      if (ebReady(ctx.settings)) await part(ctx, JOB.sync, () => syncNow(ctx));
      await part(ctx, JOB.engine, () => pipelineNow(ctx));
      await part(ctx, JOB.check, () => checksNow(ctx, undefined, before));
    },
  },
  backup: {
    at: [{ hour: 2 }],
    has: (ctx) => ctx.id !== DEMO && !!ctx.files,
    run: (ctx) => part(ctx, JOB.backup, () => saveBackup(ctx.files!, ctx.id, ctx.store.db, ctx.now())),
  },
  mirror: {
    at: [{ hour: 3 }],
    has: (ctx) => ctx.options.mirror?.ledger === ctx.id,
    // What doesn't fit in one run is for the next day.
    run: (ctx) =>
      part(ctx, JOB.mirror, async () => {
        const r = await ctx.options.mirror!.run(ctx.store.store, { maxWrites: 700 });
        // It goes on past a page that fails, so what failed has to be said here.
        const errors = Object.values(r.tables).flatMap((t) => (t?.errors as string[] | undefined) ?? []);
        if (errors.length) throw new Error(errors.length > 1 ? `${errors[0]} (and ${errors.length - 1} more)` : errors[0]);
        return r;
      }),
  },
  demo: { at: [{ hour: 4 }], has: (ctx) => ctx.id === DEMO, run: (ctx) => ctx.resetDemo() },
};

const MINUTE = 60_000;

/** When this ledger has something to do next. A job it has since this version, or this setting, is put on the list, one that now runs more often comes forward, and one it no longer has comes off. */
export async function planned(ctx: LedgerCtx): Promise<Date | null> {
  const { db } = ctx.store;
  const mine = Object.entries(JOBS).filter(([, job]) => job.has(ctx));
  const names = mine.map(([name]) => name);
  const there = new Map((await db.query<{ name: string; due_at: string }>("select name, due_at from jobs")).map((r) => [r.name, r.due_at]));
  const missing = mine.map(([name, job]) => [name, nextOf(job.at, ctx.id, ctx.now()).toISOString()] as const).filter(([name, at]) => !(there.get(name)! <= at));
  if (missing.length || [...there.keys()].some((name) => !names.includes(name)))
    await db.batch([
      ...missing.map((m) => ({ text: "insert into jobs (name, due_at) values (?, ?) on conflict (name) do update set due_at = excluded.due_at where excluded.due_at < jobs.due_at", params: [...m] })),
      { text: `delete from jobs where name not in (${marks(names)})`, params: names },
    ]);
  const due = [...[...there].filter(([name]) => names.includes(name)).map(([, at]) => at), ...missing.map(([, at]) => at)].sort();
  return due[0] ? new Date(due[0]) : null;
}

/** Does what is due. Never fails because a job did: only when the database can't be used. */
export async function runDue(ctx: LedgerCtx): Promise<void> {
  const { db } = ctx.store;
  await planned(ctx);
  for (const { name } of await db.query<{ name: string }>("select name from jobs where due_at <= ? order by due_at", [ctx.now().toISOString()])) {
    const job = JOBS[name]!;
    // Written down first: when this is cut off halfway, it is tried again a while later, not at once and for ever.
    const [{ tries }] = await db.query<{ tries: number }>("update jobs set due_at = ?, tries = tries + 1 where name = ? returning tries", [new Date(ctx.now().getTime() + 30 * MINUTE).toISOString(), name]);
    const error = tries > 3 ? "It was cut off three times." : await job.run(ctx).then(() => null, (e) => (console.error("job", name, ctx.id, e), (e as Error).message));
    await done(db, name, nextOf(job.at, ctx.id, ctx.now()), error, ctx.now());
  }
}

const done = (db: Db, name: string, next: Date, error: string | null, at: Date) =>
  db.query("update jobs set due_at = ?, tries = 0, last_ok_at = case when ? is null then ? else last_ok_at end, last_error = ? where name = ?", [next.toISOString(), error, at.toISOString(), error, name]);
