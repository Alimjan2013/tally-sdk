/**
 * Links an AI hands its user, to put a statement or a bill straight into their own tally without signing in there
 * (src/worker/routes/upload.ts). Such a link brings in files and does nothing else: it reads nothing back, works for
 * one import, and for half an hour. Only its hash is kept, so the database can't give it away.
 */
import type { Core } from "../project";
import { effectOf, mergeEffects, mergeTraces, traceOf, type Effect, type Trace } from "../together";
import { appName } from "./ai-apps";
import type { Db } from "./client";
import { hashToken, newShareToken } from "./groups";

export const UPLOAD_MINUTES = 30;
/** The tool name its import is kept under, beside the other changes of the app that made the link. */
export const UPLOAD_TOOL = "upload_link";
/** How many of the new payments are kept by name with the change; the rest are counted. */
const NAMED = 50;

export interface UploadLink {
  owner: string;
  /** Also the id of the change its import becomes. */
  id: string;
  client: string;
  why: string;
  expiresAt: string;
}

const iso = (v: unknown) => new Date(v as string).toISOString();

/** Returns the secret once; it can't be read back. */
export async function createUpload(db: Db, by: { client: string; why: string }): Promise<{ token: string; expiresAt: string }> {
  const token = newShareToken();
  await db.query("delete from upload_links where expires_at < now() - interval '7 days'");
  const [r] = await db.query("insert into upload_links (token_hash, client, why, expires_at) values ($1, $2, $3, now() + make_interval(mins => $4)) returning expires_at", [await hashToken(token), by.client, by.why, UPLOAD_MINUTES]);
  return { token, expiresAt: iso(r.expires_at) };
}

/** What a link opens, or null: unknown, used, or too old. Runs as tally_guest, which can only ask about a link it has. */
export async function openUpload(root: Db, token: string): Promise<UploadLink | null> {
  if (token.length < 20 || token.length > 100) return null;
  const [, rows] = await root.batch([{ text: "set local role tally_guest" }, { text: "select owner_id::text, id::text, client, why, expires_at from open_upload($1)", params: [await hashToken(token)] }]);
  const r = rows?.[0];
  return r ? { owner: r.owner_id, id: r.id, client: r.client, why: r.why, expiresAt: iso(r.expires_at) } : null;
}

/** An import that has begun may finish, also when it began in the last minute. */
export const keepUploadOpen = (db: Db, id: string) => db.query("update upload_links set expires_at = greatest(expires_at, now() + interval '15 minutes') where id = $1", [id]);
export const closeUpload = (db: Db, id: string) => db.query("update upload_links set used_at = now() where id = $1", [id]);

/** Keeps what one step of the import did, so all steps together can be undone as one change (undoAiChange). */
export async function recordUpload(db: Db, link: UploadLink, before: Core, after: Core, today: string): Promise<void> {
  const [row] = await db.query<{ did: Effect; trace: Trace }>("select did, trace from ai_changes where id = $1", [link.id]);
  const trace = traceOf(before, after);
  const did = effectOf(before, after, today);
  const all = row ? mergeEffects(row.did, did, new Set(row.trace.facts)) : did;
  const kept: Effect = { ...all, added: all.added.slice(0, NAMED), more: (all.more ?? 0) + Math.max(0, all.added.length - NAMED) };
  await db.query(
    `insert into ai_changes (id, client, tool, why, did, trace) values ($1, $2, $3, $4, $5::jsonb, $6::jsonb)
     on conflict (id) do update set did = excluded.did, trace = excluded.trace`,
    [link.id, link.client, UPLOAD_TOOL, link.why, JSON.stringify(kept), JSON.stringify(row ? mergeTraces(row.trace, trace) : trace)],
  );
}

export const uploadBy = (link: UploadLink) => appName(link.client);
