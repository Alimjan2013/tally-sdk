/**
 * The guest side of a shared event: what the no-login page calls. No account, only a link.
 *
 * - The secret comes in the X-Share-Token header (the page keeps it in its URL fragment), never in a path,
 *   so it stays out of logs. Only its hash is stored (event_links).
 * - Every query runs as the tally_guest role, which can see one event's members, costs, payments and log,
 *   and nothing else: no bank rows, no people, no other event (migration 0004_groups).
 * - Guests can add and fix costs and payments, add and rename people. They can't touch a cost that is the
 *   owner's bank row, remove people, or change the owner's name. Money to or from the owner stays a claim
 *   until the owner's bank shows it.
 * - The page is meant to live on its own host: list that origin in SHARE_ORIGINS for CORS.
 */
import { aiKey } from "../../core/ai";
import { Hono, type Context } from "hono";
import {
  addCost, addMember, addPayment, asGuest, deleteCost, deletePayment, GroupError, loadGroup, renameMember, resolveShare, shareScansLeft, updateCost, useShareScan,
  type CostInput, type Group, type SharedEvent,
} from "../../core/db/groups";
import type { Db } from "../../core/db/client";
import { dbFor, forUser, rootDb, usesStore } from "../../core/store-env";
import { neonStore } from "../../core/db/neon-store";
import { readReceipt, type ImageType, type Photo } from "../../core/receipts";
import { isDay } from "../../core/util";
import { UUID_RE, type Env } from "../context";
import { aiFor } from "../ingest";

export type ShareEnv = Env & {
  /** Origins allowed to call the share API from a browser (the share page's host), comma-separated. */
  SHARE_ORIGINS?: string;
  /** Receipt scans from every link of one owner together, per day (default 30). Each link also has a weekly allowance (event_links.scans_per_week, default 10). */
  SHARE_SCANS_PER_DAY?: string;
};

type ShareApp = { Bindings: ShareEnv; Variables: { event: SharedEvent; db: Db; member: string | null; token: string } };

/** At most this many changes per event per hour from guests (a link that leaked can't flood the event). */
export const GUEST_WRITES_PER_HOUR = 300;

const okCents = (v: unknown) => Number.isInteger(v) && (v as number) > 0 && (v as number) <= 100_000_000;

/** A cost body: {title, cents, paidBy, split, date?}; all optional when editing. The deep checks are in core/db/groups.ts. */
export const costBody = (creating: boolean) => (raw: any): Partial<CostInput> | string => {
  if (!raw || typeof raw !== "object") return "send {title, cents, paidBy, split, date?}";
  const out: Partial<CostInput> = {};
  if (raw.title !== undefined || creating) { if (typeof raw.title !== "string") return "title is required"; out.title = raw.title; }
  if (raw.cents !== undefined || creating) { if (!okCents(raw.cents)) return "cents must be a whole number above 0"; out.cents = raw.cents; }
  if (raw.paidBy !== undefined || creating) { if (typeof raw.paidBy !== "string" || !UUID_RE.test(raw.paidBy)) return "paidBy must be a member's id"; out.paidBy = raw.paidBy; }
  if (raw.split !== undefined || creating) { if (!raw.split || typeof raw.split !== "object") return "split is required"; out.split = raw.split; }
  if (raw.date !== undefined && raw.date !== null) { if (!isDay(raw.date)) return "date must be a day that exists, as YYYY-MM-DD"; out.date = raw.date; }
  if (JSON.stringify(out).length > 20_000) return "too big";
  return out;
};

export const paymentBody = (raw: any): { from: string; to: string; cents: number } | string => {
  if (typeof raw?.from !== "string" || !UUID_RE.test(raw.from) || typeof raw?.to !== "string" || !UUID_RE.test(raw.to)) return "from and to must be members' ids";
  if (!okCents(raw.cents)) return "cents must be a whole number above 0";
  return { from: raw.from, to: raw.to, cents: raw.cents };
};

/** What a guest sees: no bank-row ids, no link to the owner's people. */
export function guestView(e: SharedEvent, g: Group) {
  return {
    event: { name: e.name, start: e.start, end: e.end, notes: e.notes, currency: e.currency, canEdit: e.canEdit },
    members: g.members.map(({ personId: _p, ...m }) => m),
    costs: g.costs.map(({ factId, ...c }) => ({ ...c, bank: !!factId })),
    payments: g.payments.map(({ factId, ...p }) => ({ ...p, bank: !!factId })),
    balances: g.balances,
    plan: g.plan,
    log: g.log.slice(0, 50),
  };
}

export const shareRoutes = new Hono<ShareApp>();

const allowed = (env: ShareEnv) => (env.SHARE_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);

shareRoutes.use("*", async (c, next) => {
  const origin = c.req.header("origin");
  const ok = origin && allowed(c.env).includes(origin);
  const cors = (r: Response) => {
    if (ok) {
      r.headers.set("Access-Control-Allow-Origin", origin);
      r.headers.set("Vary", "Origin");
    }
    r.headers.set("Cache-Control", "no-store");
    r.headers.set("Referrer-Policy", "no-referrer");
    return r;
  };
  if (c.req.method === "OPTIONS") {
    const r = new Response(null, { status: ok ? 204 : 403 });
    if (ok) {
      r.headers.set("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE");
      r.headers.set("Access-Control-Allow-Headers", "content-type, x-share-token, x-member");
      r.headers.set("Access-Control-Max-Age", "600");
    }
    return cors(r);
  }
  if (!usesStore(c.env)) return cors(c.json({ error: "No database is set up." }, 503));
  const event = await resolveShare(rootDb(c.env), c.req.header("x-share-token") ?? "");
  if (!event) return cors(c.json({ error: "This link doesn't work (anymore). Ask for a new one." }, 404));
  const db = asGuest(rootDb(c.env), event.ownerId, event.eventId);
  c.set("event", event);
  c.set("db", db);
  c.set("token", c.req.header("x-share-token") ?? "");
  if (c.req.method !== "GET") {
    if (!event.canEdit) return cors(c.json({ error: "This page is closed: it can be read, not changed." }, 403));
    const [{ n }] = await db.query("select count(*)::int as n from group_log where event_id = $1 and at > now() - interval '1 hour'", [event.eventId]);
    if (n >= GUEST_WRITES_PER_HOUR) return cors(c.json({ error: "Too many changes in the last hour. Try again later." }, 429));
  }
  // Who is writing: the member the page says it is (for the log; it is not a sign-in, so never the owner: see write).
  const m = c.req.header("x-member");
  c.set("member", m && UUID_RE.test(m) ? m : null);
  await next();
  cors(c.res);
});

/** Run a guest write: check the body, run, answer with the whole page again (balances move with every change). */
function write<I>(path: string, method: "post" | "patch" | "delete", check: ((raw: any) => I | string) | null, run: (c: Context<ShareApp>, input: I, g: Group) => Promise<unknown>) {
  shareRoutes[method](path, async (c) => {
    const input = check ? check(await c.req.json().catch(() => null)) : (undefined as I);
    if (typeof input === "string") return c.json({ error: input }, 400);
    for (const p of ["mid", "cid", "pid"]) if (c.req.param(p) !== undefined && !UUID_RE.test(c.req.param(p) ?? "")) return c.json({ error: "bad id" }, 400);
    const { db, event } = c.var;
    try {
      const g = await loadGroup(db, event.eventId);
      // What the owner writes down is linked to their bank by itself, so a link can't write in the owner's name.
      const member = g.members.find((x) => x.id === c.var.member && !x.isOwner)?.id ?? null;
      c.set("member", member);
      await run(c, input, g);
      ownerNumbersSoon(c);
      return c.json(guestView(event, await loadGroup(db, event.eventId)));
    } catch (e) {
      if (e instanceof GroupError) return c.json({ error: e.message }, 400);
      throw e;
    }
  });
}

/**
 * A friend's change moves the owner's part of the event, so the owner's rows follow right after, in the
 * background (the groups step as the owner; it writes only when a row's numbers really change).
 */
function ownerNumbersSoon(c: Context<ShareApp>) {
  const job = neonStore(dbFor(forUser(c.env, c.var.event.ownerId))).step("groups").catch((e: Error) => console.error("groups after a guest write", e.message));
  try {
    c.executionCtx.waitUntil(job);
  } catch {
    // No execution context (tests): the job just runs.
  }
}

/** A cost that is the owner's bank row is the owner's to change. */
const notBankRow = (g: Group, id: string) => {
  const cost = g.costs.find((x) => x.id === id);
  if (!cost) throw new GroupError("no such cost");
  if (cost.factId) throw new GroupError("This cost is from the owner's bank: ask them to change it.");
};

/** GET /share -> the page: event, people, costs, payments, balances, a way to settle, recent changes. */
shareRoutes.get("/", async (c) => {
  const [g, scansLeft] = await Promise.all([loadGroup(c.var.db, c.var.event.eventId), aiKey(c.env) && c.var.event.canEdit ? shareScansLeft(rootDb(c.env), c.var.token) : Promise.resolve(0)]);
  return c.json({ ...guestView(c.var.event, g), scansLeft });
});

/** At most this many photos of one receipt, each at most this big, from a link. */
export const GUEST_SCAN = { photos: 3, bytes: 4 * 1024 * 1024 };

/** What the file's first bytes say it is: only real JPEG, PNG and WebP photos go to the model. */
function sniff(b: Uint8Array): ImageType | null {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (String.fromCharCode(...b.slice(0, 4)) === "RIFF" && String.fromCharCode(...b.slice(8, 12)) === "WEBP") return "image/webp";
  return null;
}

/**
 * POST /share/scan  (multipart: up to 3 photos of one receipt)
 * -> {store, date, total, items: [{name, cents}], scansLeft}: the receipt read by the model, to share item by item.
 * Nothing is saved: not the photo, not the items (the page saves a cost with them). Each scan takes one from the
 * link's weekly allowance and the owner's daily one, even when the photo turns out not to be a receipt.
 */
shareRoutes.post("/scan", async (c) => {
  if (!aiKey(c.env)) return c.json({ error: "Receipt scanning isn't set up here." }, 503);
  const form = await c.req.formData().catch(() => null);
  if (!form) return c.json({ error: "Send the photos as a form." }, 400);
  const photos: Photo[] = [];
  for (const v of form.values()) {
    if (typeof v === "string") continue;
    if (photos.length >= GUEST_SCAN.photos) return c.json({ error: `At most ${GUEST_SCAN.photos} photos of one receipt.` }, 400);
    if (v.size > GUEST_SCAN.bytes) return c.json({ error: "A photo is too big (4 MB at most)." }, 413);
    const data = await v.arrayBuffer();
    const type = sniff(new Uint8Array(data.slice(0, 12)));
    if (!type) return c.json({ error: "Only JPEG, PNG or WebP photos." }, 415);
    photos.push({ data, type });
  }
  if (!photos.length) return c.json({ error: "No photo." }, 400);
  const perDay = Math.max(0, Number(c.env.SHARE_SCANS_PER_DAY ?? 30) || 0);
  const quota = await useShareScan(rootDb(c.env), c.var.token, perDay);
  if (!quota.allowed) return c.json({ error: quota.perWeek && quota.used >= quota.perWeek ? `This link has used its ${quota.perWeek} receipt scans this week. Type the amounts instead.` : "No more receipt scans today. Type the amounts instead.", scansLeft: 0 }, 429);
  const scansLeft = Math.max(0, quota.perWeek - quota.used);
  // Counted as the event owner's AI call too: a link is no way round their allowance, or everyone's.
  const r = await readReceipt(aiFor(forUser(c.env, c.var.event.ownerId)), photos).catch((e: Error) => console.error("scan from a link", e.message));
  if (!r) return c.json({ error: "The receipt couldn't be read now. Type the amounts instead.", scansLeft }, 502);
  const db = c.var.db;
  const l = { text: "insert into group_log (event_id, member_id, action, data) values ($1, $2, 'receipt.scan', $3)", params: [c.var.event.eventId, c.var.member, JSON.stringify({ items: r.items.length })] };
  await db.query(l.text, l.params).catch(() => {});
  if (!r.items.length) return c.json({ error: "That doesn't look like a receipt.", scansLeft }, 422);
  if (r.currency && r.currency.toUpperCase() !== c.var.event.currency.toUpperCase())
    return c.json({ error: `The receipt is in ${r.currency}, this event counts in ${c.var.event.currency}. Type the amount in ${c.var.event.currency} instead.`, scansLeft }, 422);
  const items = r.items.slice(0, 100).map((i) => ({ name: String(i.item || i.original || "Item").slice(0, 120), cents: Math.round(Number(i.price) * 100) })).filter((i) => Number.isInteger(i.cents) && Math.abs(i.cents) <= 100_000_000);
  const sum = items.reduce((a, i) => a + i.cents, 0);
  const total = r.total != null && Number.isFinite(r.total) ? Math.round(r.total * 100) : sum;
  return c.json({ store: r.store ? String(r.store).slice(0, 80) : null, date: r.date ?? null, total, items, scansLeft });
});

const nameBody = (raw: any) => (typeof raw?.name === "string" ? { name: raw.name as string } : "name is required");

write("/members", "post", nameBody, (c, { name }) => addMember(c.var.db, c.var.event.eventId, name, c.var.member));

write("/members/:mid", "patch", nameBody, async (c, { name }, g) => {
  const m = g.members.find((x) => x.id === c.req.param("mid"));
  if (!m) throw new GroupError("no such member");
  if (m.isOwner) throw new GroupError("Only the owner can change their own name.");
  await renameMember(c.var.db, c.var.event.eventId, m.id, name, c.var.member);
});

write("/costs", "post", costBody(true), (c, input) => addCost(c.var.db, c.var.event.eventId, input as CostInput, c.var.member));

write("/costs/:cid", "patch", costBody(false), async (c, input, g) => {
  notBankRow(g, c.req.param("cid")!);
  await updateCost(c.var.db, c.var.event.eventId, c.req.param("cid")!, input, c.var.member);
});

write("/costs/:cid", "delete", null, async (c, _in, g) => {
  notBankRow(g, c.req.param("cid")!);
  await deleteCost(c.var.db, c.var.event.eventId, c.req.param("cid")!, c.var.member);
});

write("/payments", "post", paymentBody, (c, input) => addPayment(c.var.db, c.var.event.eventId, input, c.var.member));

write("/payments/:pid", "delete", null, (c) => deletePayment(c.var.db, c.var.event.eventId, c.req.param("pid")!, c.var.member));
