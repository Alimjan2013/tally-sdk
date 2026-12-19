/**
 * The owner's side of a shared event (the no-login split page): start sharing, links, people, costs.
 * Group data lives in its own tables (core/db/groups.ts), so none of these writes moves the ledger.
 */
import { Hono, type Context } from "hono";
import {
  addCost, addMember, addPayment, createShareLink, deleteCost, deletePayment, GroupError, loadGroup, lockShareLinks,
  removeMember, renameMember, revokeShareLinks, setMember, shareLinks, startGroup, updateCost,
} from "../../core/db/groups";
import type { Db } from "../../core/db/client";
import { engineStore, UUID_RE, type AppType } from "../context";
import { route } from "../route";
import { costBody, paymentBody } from "./share";

export const groupRoutes = new Hono<AppType>();

const ids = ["id", "mid", "cid", "pid"];

/** The owner's Db, after checking the event is one of theirs (RLS keeps others' out). */
async function ownerEvent(c: Context<AppType>, id: string): Promise<Db> {
  const db = engineStore(c.env).db;
  const [t] = await db.query("select 1 from things where id = $1 and type = 'event'", [id]);
  if (!t) throw new GroupError("No such event.");
  return db;
}

/** The owner's member id in the event (writes by the owner are logged as them). */
const ownerMember = async (db: Db, id: string) => ((await db.query("select id from group_members where event_id = $1 and is_owner", [id]))[0]?.id as string | undefined) ?? null;

/** GET /api/events/:id/group -> {group, links} (group is null until the event is shared). */
route(groupRoutes, "get", "/events/:id/group", { ids }, async (c, _in, id) => {
  const db = await ownerEvent(c, id);
  const has = await db.query("select 1 from group_members where event_id = $1 limit 1", [id]);
  return { group: has.length ? await loadGroup(db, id) : null, links: await shareLinks(db, id) };
});

/** POST /api/events/:id/group {ownerName, count} -> share the event: you plus count - 1 people friends rename. */
route(groupRoutes, "post", "/events/:id/group", {
  ids,
  body: (raw: any) => {
    if (typeof raw?.ownerName !== "string" || !raw.ownerName.trim() || raw.ownerName.length > 60) return "ownerName is required";
    if (!Number.isInteger(raw?.count) || raw.count < 1 || raw.count > 50) return "count must be 1 to 50";
    return { ownerName: raw.ownerName.trim() as string, count: raw.count as number };
  },
}, async (c, input, id) => {
  const db = await ownerEvent(c, id);
  await startGroup(db, id, input.ownerName, input.count);
  return { group: await loadGroup(db, id) };
});

/**
 * POST /api/events/:id/links {days?} -> {token}: a new link (shown once; only its hash is kept).
 * The page opens it as <share page>#<token>, so the secret never travels in a URL path or a log.
 */
route(groupRoutes, "post", "/events/:id/links", {
  ids,
  body: (raw: any) => {
    const days = raw?.days ?? null;
    if (days != null && (!Number.isInteger(days) || days < 1 || days > 365)) return "days must be 1 to 365";
    return { days: days as number | null };
  },
}, async (c, input, id) => {
  const db = await ownerEvent(c, id);
  const expiresAt = input.days ? new Date(Date.now() + input.days * 86_400_000).toISOString() : null;
  return { token: await createShareLink(db, id, { expiresAt }) };
});

/** POST /api/events/:id/lock -> the page stays readable but nobody can change it. DELETE opens it again. */
route(groupRoutes, "post", "/events/:id/lock", { ids }, async (c, _in, id) => ({ locked: await lockShareLinks(await ownerEvent(c, id), id, true) }));
route(groupRoutes, "delete", "/events/:id/lock", { ids }, async (c, _in, id) => ({ unlocked: await lockShareLinks(await ownerEvent(c, id), id, false) }));

/** DELETE /api/events/:id/links -> every link of the event stops working. */
route(groupRoutes, "delete", "/events/:id/links", { ids }, async (c, _in, id) => ({ revoked: await revokeShareLinks(await ownerEvent(c, id), id) }));

/** POST /api/events/:id/members {name} -> someone new joins (only costs added from now on include them). */
route(groupRoutes, "post", "/events/:id/members", { ids, body: (raw: any) => (typeof raw?.name === "string" ? { name: raw.name as string } : "name is required") }, async (c, input, id) => {
  const db = await ownerEvent(c, id);
  return { id: await addMember(db, id, input.name, await ownerMember(db, id)) };
});

/** PATCH /api/events/:id/members/:mid any of {name, personId (a person thing, or null), left} */
route(groupRoutes, "patch", "/events/:id/members/:mid", {
  ids,
  body: (raw: any) => {
    if (!raw || typeof raw !== "object") return "send {name?, personId?, left?}";
    if (raw.name !== undefined && typeof raw.name !== "string") return "name must be text";
    if (raw.personId !== undefined && raw.personId !== null && !(typeof raw.personId === "string" && UUID_RE.test(raw.personId))) return "personId must be a person's id or null";
    if (raw.left !== undefined && typeof raw.left !== "boolean") return "left must be true or false";
    return raw as { name?: string; personId?: string | null; left?: boolean };
  },
}, async (c, input) => {
  const id = c.req.param("id")!;
  const mid = c.req.param("mid")!;
  const db = await ownerEvent(c, id);
  if (input.personId) {
    const [p] = await db.query("select 1 from things where id = $1 and type = 'person'", [input.personId]);
    if (!p) throw new GroupError("No such person.");
  }
  if (input.name !== undefined) await renameMember(db, id, mid, input.name, await ownerMember(db, id));
  if (input.personId !== undefined || input.left !== undefined) await setMember(db, id, mid, { personId: input.personId, left: input.left });
  return { ok: true };
});

/** DELETE /api/events/:id/members/:mid -> only someone who took no part; anyone else can only leave. */
route(groupRoutes, "delete", "/events/:id/members/:mid", { ids }, async (c) => {
  const id = c.req.param("id")!;
  await removeMember(await ownerEvent(c, id), id, c.req.param("mid")!);
  return { ok: true };
});

/** POST /api/events/:id/costs {title, cents, paidBy, split, date?} */
route(groupRoutes, "post", "/events/:id/costs", { ids, body: costBody(true) }, async (c, input, id) => {
  const db = await ownerEvent(c, id);
  return { id: await addCost(db, id, input as any, await ownerMember(db, id)) };
});

/** PATCH /api/events/:id/costs/:cid any of {title, cents, paidBy, split, date} */
route(groupRoutes, "patch", "/events/:id/costs/:cid", { ids, body: costBody(false) }, async (c, input) => {
  const id = c.req.param("id")!;
  const db = await ownerEvent(c, id);
  await updateCost(db, id, c.req.param("cid")!, input, await ownerMember(db, id));
  return { ok: true };
});

route(groupRoutes, "delete", "/events/:id/costs/:cid", { ids }, async (c) => {
  const id = c.req.param("id")!;
  const db = await ownerEvent(c, id);
  await deleteCost(db, id, c.req.param("cid")!, await ownerMember(db, id));
  return { ok: true };
});

/** POST /api/events/:id/payments {from, to, cents} -> money between two people (yours waits for your bank row). */
route(groupRoutes, "post", "/events/:id/payments", { ids, body: paymentBody }, async (c, input, id) => {
  const db = await ownerEvent(c, id);
  return { id: await addPayment(db, id, input, await ownerMember(db, id)) };
});

route(groupRoutes, "delete", "/events/:id/payments/:pid", { ids }, async (c) => {
  const id = c.req.param("id")!;
  const db = await ownerEvent(c, id);
  await deletePayment(db, id, c.req.param("pid")!, await ownerMember(db, id));
  return { ok: true };
});
