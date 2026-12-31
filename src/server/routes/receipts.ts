import { aiKey } from "../../core/ai";
import { Hono } from "hono";
import { dbStore } from "../../core/db/core";
import { runStep } from "../../core/pipeline";
import { addDays } from "../../core/util";
import { MAX_TEXT, demoReceipt, findCandidates, IMAGE_TYPES, MAX_PHOTOS, readReceipt, validateSave, type ImageType, type Photo, type RowReceipt } from "../../core/receipts";
import { parseSharedBy, fxRate, GUESSED_DAYS_BEFORE, itemsSum } from "../../core/steps/receipts";
import { FILE_PATH, fileKeyOf, fileOwner, listFiles, trySaveFiles } from "../../core/files";
import { HTTPException } from "hono/http-exception";
import { st, UUID_RE, type AppType, type Env } from "../context";
import { dbFor } from "../../core/store-env";
import { aiFor, fileByReceipt } from "../ingest";
import { route } from "../route";

export const receiptsRoutes = new Hono<AppType>();

/** Is this document the caller's? Its key says so; an older key without a user has to be on one of their own receipts. */
async function isMyFile(env: Env, key: string): Promise<boolean> {
  const owner = fileOwner(key);
  if (owner) return owner === env.TALLY_USER_ID;
  const [mine] = await dbFor(env).query("select 1 from facts where type = 'document' and data ->> 'fileKey' = $1 limit 1", [key]);
  return !!mine;
}

const MAX_IMAGE = 5 * 1024 * 1024;
const MAX_IMAGES_TOTAL = 20 * 1024 * 1024;

/**
 * The photos of one receipt from a multipart/form-data body: every image file in it, in the
 * order sent (a long receipt in several photos). Text fields come back in `fields`.
 */
export async function formPhotos(req: Request): Promise<{ photos: Photo[]; fields: Record<string, string> } | string> {
  const form = await req.formData().catch(() => null);
  if (!form) return "Could not read the form data.";
  const photos: Photo[] = [];
  const fields: Record<string, string> = {};
  let total = 0;
  for (const [name, v] of form.entries()) {
    if (typeof v === "string") {
      fields[name] = v;
      continue;
    }
    const file = v as File;
    if (!file.size) continue;
    const type = (file.type || "").toLowerCase() as ImageType;
    if (!IMAGE_TYPES.includes(type)) return `${file.name || "A file"} is not a JPEG, PNG or WebP photo.`;
    if (file.size > MAX_IMAGE) return `${file.name || "A photo"} is over 5 MB. Send a smaller one.`;
    total += file.size;
    photos.push({ data: await file.arrayBuffer(), type });
  }
  if (photos.length > MAX_PHOTOS) return `Send at most ${MAX_PHOTOS} photos of one receipt.`;
  if (total > MAX_IMAGES_TOTAL) return "The photos are over 20 MB together. Send smaller ones.";
  return { photos, fields };
}

/**
 * POST /api/receipts/read   body: the photo (Content-Type image/jpeg|png|webp), or several photos
 * of one long receipt as multipart/form-data (any field names, in order, up to 8).
 * -> { receipt, sum, candidates, saved }: items read by the AI model, the bank rows it could belong to,
 * and the receipts already saved that look like this one (same total, day and shop), to warn before it is saved twice.
 */
receiptsRoutes.post("/receipts/read", async (c) => {
  const type = (c.req.header("Content-Type") ?? "").split(";")[0].trim().toLowerCase() as ImageType | "multipart/form-data";
  let photos: Photo[];
  if (type === "multipart/form-data") {
    const form = await formPhotos(c.req.raw);
    if (typeof form === "string") return c.json({ error: form }, 400);
    photos = form.photos;
  } else {
    if (!IMAGE_TYPES.includes(type)) return c.json({ error: "send the photo as image/jpeg, image/png or image/webp" }, 415);
    const image = await c.req.arrayBuffer();
    if (image.byteLength > MAX_IMAGE) return c.json({ error: "image is over 5 MB, send a smaller one" }, 413);
    photos = image.byteLength ? [{ data: image, type }] : [];
  }
  if (!photos.length) return c.json({ error: "empty image" }, 400);
  const today = await st(c).today();

  // The demo has no AI model: it reads a made-up receipt.
  if (!aiKey(c.env) && !c.get("demo")) return c.json({ error: "Receipt reading is not set up: the worker needs the AI_API_KEY secret." }, 503);

  const read = c.get("demo") ? demoReceipt(today) : await readReceipt(aiFor(c.env), photos);
  // Keep the photos (only of something that is a receipt); the key goes back with the items on save.
  const fileKey = read.items.length ? await trySaveFiles(c.env.BACKUPS, photos, c.env.TALLY_USER_ID!) : undefined;
  const receipt = { ...read, fileKey };
  const date = receipt.date ?? today;
  const before = receipt.date ? 4 : GUESSED_DAYS_BEFORE; // no date on it: the payment may be weeks old
  const rows = await st(c).rows.list({ from: addDays(date, -before), to: addDays(date, 4) });
  const { currency: home } = await st(c).know();
  const rate = await fxRate(receipt.currency, home, date);
  const candidates = findCandidates(rows, date, receipt.total, 8, { currency: receipt.currency, home, rate, incoming: receipt.incoming, anyKind: receipt.kind === "transfer", daysBefore: before });
  // Tell the UI which of the likely rows already have items, so a receipt isn't saved twice.
  for (const cand of candidates.filter((x) => x.exact)) cand.linkedItems = (await st(c).receipts.linkedItemIds(cand.id)).length;
  const sum = itemsSum(receipt.items);
  const saved = receipt.items.length ? await st(c).receipts.alike(date, receipt.total ?? sum, { dateGuessed: !receipt.date, store: receipt.store }) : [];
  return c.json({ receipt, sum, candidates, saved });
});

/**
 * POST /api/receipts   body: { date, ledgerRow, items: [{ item, price, discount, subCategory }], replace? }
 * Saves the items to Receipt items, linked to the ledger row. 409 if that row already has items
 * (send replace: true to swap them). A payment nobody has filed yet is filed by its receipt: `row` is how it stands now.
 */
receiptsRoutes.post("/receipts", async (c) => {
  const req = validateSave(await c.req.json().catch(() => null));
  if (typeof req === "string") return c.json({ error: req }, 400);
  if (req.fileKey && !(await isMyFile(c.env, req.fileKey))) return c.json({ error: "That photo isn't yours." }, 403);
  if (req.ledgerRow && !(await st(c).rows.get(req.ledgerRow))) return c.json({ error: "No such payment." }, 400);
  const result = await st(c).receipts.save({ ...req, source: req.source ?? "web" });
  if ("conflict" in result) return c.json({ error: `That bank row already has ${result.conflict} receipt items.`, conflict: result.conflict }, 409);
  if (!req.ledgerRow) return c.json(result);
  return c.json({ ...result, row: await fileByReceipt(c.env, req.ledgerRow) });
});

/**
 * POST /api/receipts/auto[?date=YYYY-MM-DD&force=1&sharedBy=N]   one call for iPhone Shortcuts and scripts.
 * Body: a photo (Content-Type image/*), receipt text (text/plain), JSON { "text": "...", "SharedBy": N },
 * or multipart/form-data with one or more photos of one long receipt (read as one) and an optional SharedBy field.
 * SharedBy N > 1 sets the payment's Share to 1/N (now, or when it is linked later).
 * Reads the receipt, saves the items and links them to the one payment with the same amount,
 * or leaves them waiting for the next bank import. -> 200 { status, message, link?, receiptId?, ... }
 * status: linked | waiting | duplicate (same date + total already saved) | empty | error.
 * Always 200 (except a wrong token), so an iPhone Shortcut can show `message` whatever happened.
 */
receiptsRoutes.post("/receipts/auto", async (c) => {
  const fail = (message: string) => c.json({ status: "error", message, error: message });
  const type = (c.req.header("Content-Type") ?? "").split(";")[0].trim().toLowerCase();
  let input: ArrayBuffer | string | Photo[];
  let sharedRaw: unknown = c.req.query("sharedBy") ?? c.req.query("SharedBy");
  if (type === "multipart/form-data") {
    const form = await formPhotos(c.req.raw);
    if (typeof form === "string") return fail(form);
    const f = form.fields;
    input = form.photos.length ? form.photos : (f.text ?? "");
    sharedRaw = f.SharedBy ?? f.sharedBy ?? f.shared_by ?? sharedRaw;
  } else if (IMAGE_TYPES.includes(type as ImageType)) {
    input = await c.req.arrayBuffer();
    if (input.byteLength > MAX_IMAGE) return fail("The image is over 5 MB. Send a smaller one.");
  } else if (type === "application/json") {
    const body: any = await c.req.json().catch(() => null);
    input = typeof body?.text === "string" ? body.text : "";
    sharedRaw = body?.SharedBy ?? body?.sharedBy ?? body?.shared_by ?? sharedRaw;
  } else input = await c.req.text();
  if (typeof input === "string" ? !input.trim() : Array.isArray(input) ? !input.length : !input.byteLength) return fail("Nothing was sent. Send the receipt text, or a photo.");
  if (typeof input === "string" && input.length > MAX_TEXT) return fail("The text is too long for one receipt.");
  const date = c.req.query("date");
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return fail("date must be YYYY-MM-DD.");

  const sharedBy = parseSharedBy(sharedRaw);
  if (sharedRaw != null && sharedRaw !== "" && sharedBy === undefined) return fail("SharedBy must be a whole number from 1 to 20.");

  // Shortcuts' "Get Contents of URL" stops on any error code, so a problem is a 200 with status "error" too.
  if (!aiKey(c.env)) return fail("Receipt reading is not set up: the worker needs the AI_API_KEY secret.");
  const kept: Photo[] = Array.isArray(input) ? input : typeof input === "string" ? [] : [{ data: input, type: type as ImageType }];
  const fileKey = await trySaveFiles(c.env.BACKUPS, kept, c.env.TALLY_USER_ID!);
  let res;
  try {
    res = await st(c).autoReceipt(aiFor(c.env), input, {
      source: "shortcut",
      fileKey,
      mediaType: IMAGE_TYPES.includes(type as ImageType) ? (type as ImageType) : undefined,
      date,
      force: c.req.query("force") === "1",
      sharedBy,
    });
  } catch (e) {
    console.error(e);
    return fail(`Not saved: ${(e as Error).message}`);
  }
  if (res.status === "linked" && res.payment) await fileByReceipt(c.env, res.payment.id);
  return c.json(withLink(res, new URL(c.req.url).origin));
});

/**
 * Where to see (and remove) what the Shortcut saved: the payment's row panel, or the waiting
 * receipt on the Receipts page. Always answered with 200, so Shortcuts shows the message.
 */
export function withLink<T extends { status: string; message: string; receiptId?: string; payment?: { id: string } }>(res: T, origin: string): T & { link?: string } {
  const link = res.payment ? `${origin}/transactions?row=${res.payment.id}` : res.receiptId ? `${origin}/inbox?receipt=${encodeURIComponent(res.receiptId)}` : undefined;
  if (!link) return res;
  const verb = res.status === "duplicate" ? "See it" : "Check or remove it";
  return { ...res, link, message: `${res.message} ${verb}: ${link}` };
}

/**
 * POST /api/receipts/link[?dryRun=1]
 * Links receipts saved with "No bank row" to their payment, once it has been imported.
 * Also runs after every bank import.
 */
route(receiptsRoutes, "post", "/receipts/link", { ids: [] }, (c) => runStep(dbStore(st(c).db), "receipts", {}, !!c.req.query("dryRun")));

/** A receipt with the photos and documents it was read from. */
async function withFiles(env: Env, r: RowReceipt) {
  const bucket = env.BACKUPS;
  const files = bucket && r.fileKeys?.length ? (await Promise.all(r.fileKeys.map((k) => listFiles(bucket, k).catch(() => [])))).flat() : [];
  return { ...r, files: files.map((f) => ({ ...f, url: `/files/${f.key}` })) };
}

route(receiptsRoutes, "get", "/transactions/:id/receipt", {}, async (c, _, id) => withFiles(c.env, await st(c).receipts.ofRow(id)));

/** GET /api/files/documents/… -> one original receipt photo, PDF or email, only of your own receipts. */
receiptsRoutes.get("/files/*", async (c) => {
  const key = c.req.path.replace(/^\/api\/files\//, "");
  if (!FILE_PATH.test(key)) return c.json({ error: "bad file name" }, 400);
  // The same answer as for a file that isn't there: whether someone else has it is theirs to know.
  if (!c.env.BACKUPS || !(await isMyFile(c.env, fileKeyOf(key)))) return c.json({ error: "not found" }, 404);
  const obj = await c.env.BACKUPS.get(key);
  if (!obj) return c.json({ error: "not found" }, 404);
  const type = obj.httpMetadata?.contentType || "application/octet-stream";
  return new Response(obj.body, {
    headers: {
      "Content-Type": type,
      "Content-Disposition": `${/^(image\/|application\/pdf)/.test(type) ? "inline" : "attachment"}; filename="${key.split("/").pop()}"`,
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    },
  });
});

/** DELETE /api/transactions/:id/receipt -> removes every receipt item on this payment. Undo: POST /api/receipts/restore. */
route(receiptsRoutes, "delete", "/transactions/:id/receipt", {}, (c, _, id) => st(c).receipts.remove({ ledgerRow: id }));

/** DELETE /api/receipts/:receiptId -> removes one saved receipt (linked or still waiting). */
route(receiptsRoutes, "delete", "/receipts/:receiptId", { ids: [] }, async (c) => {
  const receiptId = c.req.param("receiptId") ?? "";
  if (!/^[0-9a-z-]{1,60}$/i.test(receiptId)) throw new Error("bad receipt id");
  const res = await st(c).receipts.remove({ receiptId });
  if (!res.removed) throw new HTTPException(404, { message: "no receipt with that id (already removed?)" });
  return res;
});

/** POST /api/receipts/restore  body: { pageIds } -> undo a removal: items back, item table and Share rebuilt. */
route(
  receiptsRoutes,
  "post",
  "/receipts/restore",
  { ids: [], body: (b) => (Array.isArray(b?.pageIds) && b.pageIds.length && b.pageIds.length <= 150 && b.pageIds.every((x: unknown) => typeof x === "string" && UUID_RE.test(x)) ? { ids: b.pageIds as string[] } : "pageIds must be a list of item page ids") },
  async (c, { ids }) => {
    const res = await st(c).receipts.restore(ids);
    if (res.ledgerRow) await fileByReceipt(c.env, res.ledgerRow);
    return res;
  },
);

/** GET /api/receipts/status -> whether receipt reading is set up (AI_API_KEY present). */
receiptsRoutes.get("/receipts/status", (c) => c.json({ ready: c.get("demo") || !!aiKey(c.env) }));

/** GET /api/receipts/:receiptId -> one saved receipt, also while it waits for its payment: its lines and its files. After /receipts/status, which it would match. */
route(receiptsRoutes, "get", "/receipts/:receiptId", { ids: [] }, async (c) => {
  const r = await st(c).receipts.get(c.req.param("receiptId") ?? "");
  if (!r) throw new HTTPException(404, { message: "no receipt with that id (removed?)" });
  return withFiles(c.env, r);
});
