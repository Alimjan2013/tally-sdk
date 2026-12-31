/**
 * Links an AI hands its user, to put a statement or a bill straight into their own tally without signing in there
 * (src/server/routes/upload.ts). Such a link brings in files and does nothing else: it reads nothing back, works for
 * one import, and for half an hour. Only its hash is kept, so the database can't give it away.
 */
import type { Core } from "../core/project";
import { effectOf, mergeEffects, mergeTraces, traceOf, type Effect, type Trace } from "../core/together";
import { appName } from "./ai-apps";
import { json, now, parsed, type Db } from "./db";
import { hashToken, newToken } from "../core/tokens";

export const UPLOAD_MINUTES = 30;
/** The tool name its import is kept under, beside the other changes of the app that made the link. */
export const UPLOAD_TOOL = "upload_link";
/** How many of the new payments are kept by name with the change; the rest are counted. */
const NAMED = 50;

export interface UploadLink {
  /** Also the id of the change its import becomes. */
  id: string;
  client: string;
  why: string;
  expiresAt: string;
}

const MINUTE = 60_000;
const inFrom = (ms: number) => new Date(Date.now() + ms).toISOString();
/** No import needs more requests than this. */
const MOST_CALLS = 300;

/** Returns the secret once; it can't be read back. */
export async function createUpload(db: Db, ledger: string, by: { client: string; why: string }): Promise<{ token: string; expiresAt: string }> {
  const token = newToken(ledger);
  const expiresAt = inFrom(UPLOAD_MINUTES * MINUTE);
  await db.batch([
    { text: "delete from upload_links where expires_at < ?", params: [inFrom(-7 * 24 * 60 * MINUTE)] },
    { text: "insert into upload_links (id, token_hash, client, why, created_at, expires_at) values (?, ?, ?, ?, ?, ?)", params: [crypto.randomUUID(), await hashToken(token), by.client, by.why, now(), expiresAt] },
  ]);
  return { token, expiresAt };
}

/** What a link opens, or null: unknown, used, too old, or asked more often than any import needs. */
export async function openUpload(db: Db, token: string): Promise<UploadLink | null> {
  const [r] = await db.query("update upload_links set calls = calls + 1 where token_hash = ? and used_at is null and expires_at > ? and calls < ? returning id, client, why, expires_at", [await hashToken(token), now(), MOST_CALLS]);
  return r ? { id: r.id, client: r.client, why: r.why, expiresAt: r.expires_at } : null;
}

/** An import that has begun may finish, also when it began in the last minute. */
export const keepUploadOpen = (db: Db, id: string) => db.query("update upload_links set expires_at = max(expires_at, ?) where id = ?", [inFrom(15 * MINUTE), id]);
export const closeUpload = (db: Db, id: string) => db.query("update upload_links set used_at = ? where id = ?", [now(), id]);

/** Keeps what one step of the import did, so all steps together can be undone as one change (undoAiChange). */
export async function recordUpload(db: Db, link: UploadLink, before: Core, after: Core, today: string): Promise<void> {
  const [saved] = await db.query("select did, trace from ai_changes where id = ?", [link.id]);
  const row = saved && { did: parsed<Effect>(saved.did), trace: parsed<Trace>(saved.trace) };
  const trace = traceOf(before, after);
  const did = effectOf(before, after, today);
  const all = row ? mergeEffects(row.did, did, new Set(row.trace.facts)) : did;
  const kept: Effect = { ...all, added: all.added.slice(0, NAMED), more: (all.more ?? 0) + Math.max(0, all.added.length - NAMED) };
  await db.query(
    `insert into ai_changes (id, client, tool, why, did, trace, at) values (?, ?, ?, ?, ?, ?, ?)
     on conflict (id) do update set did = excluded.did, trace = excluded.trace`,
    [link.id, link.client, UPLOAD_TOOL, link.why, json(kept), json(row ? mergeTraces(row.trace, trace) : trace), now()],
  );
}

export const uploadBy = (link: UploadLink) => appName(link.client);
