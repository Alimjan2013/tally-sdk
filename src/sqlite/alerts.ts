/** The alerts of one ledger: what the checks found (core/alerts.ts), which jobs failed, and what you have seen. */
import { describe, JOB, type Alert, type AlertKind, type Found } from "../core/alerts";
import { json, marks, now, parsed, type Db, type Statement } from "./db";

/**
 * Saves what a check found: new problems open, ones seen again stay open (or dismissed), and open
 * ones of these kinds that weren't found are resolved. `subjects` limits resolving to one job.
 */
export async function saveFound(db: Db, kinds: AlertKind[], found: Found[], subjects?: string[]): Promise<{ found: number }> {
  const at = now();
  const key = (a: { kind: string; subject: string; ref: string }) => JSON.stringify([a.kind, a.subject, a.ref]);
  const seen = new Set(found.map(key));
  const open = await db.query<{ id: string; kind: AlertKind; subject: string; ref: string }>(`select id, kind, subject, ref from alerts where status = 'open' and kind in (${marks(kinds)})`, kinds);
  const gone = open.filter((a) => (!subjects || subjects.includes(a.subject)) && !seen.has(key(a)));
  await db.batch([
    ...found.map((f): Statement => ({
      text: `insert into alerts (id, kind, subject, ref, detail, status, first_seen, last_seen) values (?, ?, ?, ?, ?, 'open', ?, ?)
             on conflict (kind, subject, ref) do update set detail = excluded.detail, last_seen = excluded.last_seen, times = times + 1,
               resolved_at = case when status = 'dismissed' then resolved_at end,
               status = case when status = 'dismissed' then 'dismissed' else 'open' end`,
      params: [crypto.randomUUID(), f.kind, f.subject, f.ref, json(f.detail), at, at],
    })),
    ...gone.map((a): Statement => ({ text: "update alerts set status = 'resolved', resolved_at = ? where id = ?", params: [at, a.id] })),
  ]);
  return { found: found.length };
}

/** Closes these: what they were about is over. */
export const resolveAlerts = (db: Db, ids: string[]) => db.batch(ids.map((id): Statement => ({ text: "update alerts set status = 'resolved', resolved_at = ? where id = ?", params: [now(), id] })));

/** Runs a job and keeps its alert: failures open (or count up) "<job> failed", a success resolves it. */
export async function recordJob<T>(db: Db, job: string, fn: () => Promise<T>): Promise<T> {
  try {
    const r = await fn();
    await saveFound(db, ["job_failed"], [], [job]).catch((e) => console.error("alert not saved", e));
    return r;
  } catch (e) {
    const error = ((e as Error)?.message ?? String(e)).slice(0, 500);
    await saveFound(db, ["job_failed"], [{ kind: "job_failed", subject: job, ref: "", detail: { error, at: new Date().toISOString() } }], []).catch((x) => console.error("alert not saved", x));
    throw e;
  }
}

/**
 * Keeps one alert per pipeline step ("Judgment engine · rules"): a step that failed opens it, a step that ran
 * resolves it, and steps that didn't run are left alone. The pipeline goes on after a failed step, so without
 * this nobody would hear of it. Returns `out` as it came.
 */
export async function recordSteps<T extends Record<string, unknown>>(db: Db, out: T): Promise<T> {
  const subject = (step: string) => `${JOB.engine} · ${step}`;
  const error = (r: unknown) => (r as { error?: string; modelError?: string } | null)?.error ?? (r as { modelError?: string } | null)?.modelError;
  const found: Found[] = Object.entries(out)
    .filter(([, r]) => error(r))
    .map(([step, r]) => ({ kind: "job_failed", subject: subject(step), ref: "", detail: { error: error(r)!.slice(0, 500), at: new Date().toISOString() } }));
  await saveFound(db, ["job_failed"], found, Object.keys(out).map(subject)).catch((e) => console.error("alert not saved", e));
  return out;
}

/** You downloaded a copy of everything: this month is done, and next month asks for the next one. */
export const copyTaken = (db: Db, day: string) =>
  db.query(
    `insert into alerts (id, kind, subject, ref, detail, status, first_seen, last_seen) values (?, 'copy_due', 'copy', ?, ?, 'dismissed', ?, ?)
     on conflict (kind, subject, ref) do update set detail = excluded.detail, status = 'dismissed', last_seen = excluded.last_seen`,
    [crypto.randomUUID(), day.slice(0, 7), json({ last: day }), now(), now()],
  );

/** From the 1st: this month's copy, for someone who took one before. Nobody else is asked. */
export async function copyDue(db: Db, today: string) {
  const [before] = await db.query<{ last: string }>("select detail ->> 'last' as last from alerts where kind = 'copy_due' order by last desc limit 1");
  return saveFound(db, ["copy_due"], before ? [{ kind: "copy_due", subject: "copy", ref: today.slice(0, 7), detail: { last: before.last } }] : []);
}

/** One alert per bank line that can't be read, so a payment never just goes missing. It stays until you've seen it. */
export async function recordUnread(db: Db, unread: string[]) {
  if (!unread.length) return;
  const found: Found[] = unread.map((line) => ({ kind: "job_failed", subject: "Reading a bank line", ref: line.slice(0, 200), detail: { error: `It is not in your totals, add it by hand: ${line}`.slice(0, 500) } }));
  await saveFound(db, ["job_failed"], found, []);
}

export async function listAlerts(db: Db, status: "open" | "all" = "open"): Promise<Alert[]> {
  const rows = await db.query(`select * from alerts ${status === "open" ? "where status = 'open'" : ""} order by last_seen desc, rowid desc limit 100`);
  return rows.map((r) => {
    const f: Found = { kind: r.kind, subject: r.subject, ref: r.ref, detail: parsed(r.detail) };
    return { ...f, id: r.id, status: r.status, times: r.times, firstSeen: r.first_seen, lastSeen: r.last_seen, ...describe(f) };
  });
}

/** "Seen it": the alert stays closed even if the check finds the same problem again. Undo: reopen. */
export async function setAlertStatus(db: Db, id: string, status: "dismissed" | "open") {
  const [r] = await db.query<{ status: string }>("select status from alerts where id = ?", [id]);
  if (!r) throw new Error("no such alert");
  await db.query("update alerts set status = ?, resolved_at = ? where id = ?", [status, status === "open" ? null : now(), id]);
  return { ok: true, before: r.status };
}
