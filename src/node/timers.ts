/** One moment per ledger or event to wake it at, kept in a table so it also holds after a restart. */
import type { DatabaseSync } from "node:sqlite";

/** setTimeout takes no more: longer waits are cut in pieces. */
const LONGEST = 2 ** 31 - 1;
const MINUTE = 60_000;

export interface Timers {
  set(unit: string, at: Date | null): void;
  stop(): void;
}

/** `wake` gets the unit whose moment came. When it fails it is called again: after a minute, then two, and at most an hour apart. */
export function timers(db: DatabaseSync, wake: (unit: string) => Promise<void>, now: () => number = Date.now): Timers {
  db.exec("create table if not exists wakes (unit text primary key, at integer not null)");
  // The object says which setting this is: one made while `wake` runs is another object, and stays.
  const due = new Map<string, { at: number; tries: number }>();
  for (const r of db.prepare("select unit, at from wakes").all()) due.set(r.unit as string, { at: r.at as number, tries: 0 });
  const save = db.prepare("insert into wakes (unit, at) values (?, ?) on conflict (unit) do update set at = excluded.at");
  const remove = db.prepare("delete from wakes where unit = ?");
  const running = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  function plan() {
    clearTimeout(timer);
    const next = Math.min(...[...due].filter(([unit]) => !running.has(unit)).map(([, d]) => d.at));
    if (stopped || next === Infinity) return;
    timer = setTimeout(ring, Math.min(Math.max(next - now(), 0), LONGEST));
    // The server keeps the process alive, not this.
    timer.unref();
  }

  function put(unit: string, d: { at: number; tries: number } | null) {
    if (d) save.run(unit, d.at);
    else remove.run(unit);
    if (d) due.set(unit, d);
    else due.delete(unit);
  }

  async function run(unit: string, mine: { at: number; tries: number }) {
    running.add(unit);
    const ok = await wake(unit).then(() => true, (e) => (console.error(`tally: waking ${unit} failed`, e), false));
    running.delete(unit);
    // Taken off only now, so a crash in the middle wakes it again after the restart.
    if (!stopped && due.get(unit) === mine) put(unit, ok ? null : { at: now() + Math.min(MINUTE * 2 ** mine.tries, 60 * MINUTE), tries: mine.tries + 1 });
    plan();
  }

  function ring() {
    for (const [unit, d] of due) if (d.at <= now() && !running.has(unit)) void run(unit, d);
    plan();
  }

  plan();
  return {
    set(unit, at) {
      if (at && Number.isNaN(at.getTime())) throw new Error("wakeAt: that is not a time.");
      // Also while closing: what is still being finished may set one, for after the restart.
      put(unit, at && { at: at.getTime(), tries: 0 });
      plan();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
