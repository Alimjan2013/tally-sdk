/**
 * The upload page of a link an AI made for its user (sqlite/uploads.ts): no sign-in, only the link.
 *
 * - The secret comes in the X-Upload-Token header (the page keeps it in its URL fragment), never in a path, so it stays out of logs.
 * - It imports files the way the Import page does. It answers only about the file it was given: how many lines are new,
 *   how many tally has. Never a payment, a category or a rule of the user's.
 * - One import, then it is closed. It also stops when the user no longer lets that app change things.
 * - The import is one change of that app: listed in Settings, undone as a whole.
 */
import { Hono } from "hono";
import { accessOf } from "../../sqlite/ai-apps";
import { closeUpload, keepUploadOpen, openUpload, recordUpload, uploadBy, type UploadLink } from "../../sqlite/uploads";
import { SOURCES } from "../../sources";
import type { LedgerCtx } from "../context";
import { finishImport, fromDay, importStatement, previewFiles, readFiles } from "./imports";

/** Also what the front says for a token no link ever had. */
export const NO_UPLOAD = { error: "This link doesn't work anymore. Ask your AI for a new one." };

export const uploadRoutes = new Hono<{ Bindings: LedgerCtx; Variables: { link: UploadLink } }>();

uploadRoutes.use("*", async (c, next) => {
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  const { db } = c.env.store;
  const link = await openUpload(db, c.req.header("x-upload-token") ?? "");
  if (!link || (await accessOf(db, link.client)) !== "edit") return c.json(NO_UPLOAD, 404);
  c.set("link", link);
  await next();
});

/** What a step of the import changed is kept, so that undoing takes it along. */
async function kept<T>({ store }: LedgerCtx, link: UploadLink, work: () => Promise<T>): Promise<T> {
  const before = await store.store.load();
  try {
    return await work();
  } finally {
    // Also when it broke off halfway: what is in must be undoable.
    await recordUpload(store.db, link, before, await store.store.load(), await store.today());
  }
}

const failed = (e: unknown) => ({ error: (e as Error).message });

/** GET /upload -> { app, why, expiresAt, sources }: who asked for the file and what for, and the kinds of file tally reads. */
uploadRoutes.get("/", (c) => {
  const link = c.get("link");
  return c.json({ app: uploadBy(link), why: link.why, expiresAt: link.expiresAt, sources: SOURCES.map(({ id, label }) => ({ id, label })) });
});

/** POST /upload/preview {files} -> { files }: what each file is and how many of its lines are new. Writes nothing. */
uploadRoutes.post("/preview", async (c) => {
  const files = readFiles(await c.req.json().catch(() => null));
  if (typeof files === "string") return c.json({ error: files }, 400);
  try {
    const seen = await previewFiles(c.env.store, files);
    // `rows` say how your rules would file each line, and `missing` which bills you have: neither is the link's to tell.
    return c.json({ files: (seen.files as Record<string, unknown>[]).map(({ rows: _r, needsReview: _n, ...f }) => f) });
  } catch (e) {
    return c.json(failed(e), 400);
  }
});

/** POST /upload/statement {name, text, bank, elsewhere?, days?} -> { created, errors, unread, from }: one file in, as /api/import/statement. */
uploadRoutes.post("/statement", async (c) => {
  const files = readFiles({ files: [await c.req.json().catch(() => null)] });
  if (typeof files === "string") return c.json({ error: files }, 400);
  const link = c.get("link");
  try {
    await keepUploadOpen(c.env.store.db, link.id);
    const { created, errors, unread, from } = await kept(c.env, link, () => importStatement(c.env, files[0]!));
    return c.json({ created, errors, unread, from });
  } catch (e) {
    return c.json(failed(e), 400);
  }
});

/** POST /upload/finish {from} -> links what came in, and closes the link. */
uploadRoutes.post("/finish", async (c) => {
  const input = fromDay(await c.req.json().catch(() => null));
  if (typeof input === "string") return c.json({ error: input }, 400);
  const link = c.get("link");
  try {
    await closeUpload(c.env.store.db, link.id);
    await kept(c.env, link, () => finishImport(c.env, input.from));
    return c.json({ ok: true });
  } catch (e) {
    return c.json(failed(e), 400);
  }
});
