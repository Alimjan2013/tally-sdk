/**
 * The owner's side of a shared event (the no-login split page): start sharing, links, people, costs.
 * All of it is kept in the event's own database (sqlite/event.ts); none of these writes moves the ledger.
 */
import { Hono, type Context } from "hono";
import { GroupError, type Group } from "../../core/shared-event";
import { viewOf } from "../../core/view";
import { json } from "../../sqlite/db";
import type { LedgerStore } from "../../sqlite/ledger";
import { UUID_RE, type AppType, st } from "../context";
import { route } from "../route";
import { eventOf, infoOf, sharedIds, type OwnerCalls } from "../shared-events";
import { costBody, paymentBody } from "./share";

export const groupRoutes = new Hono<AppType>();

const factBody = (raw: any) => (raw && (raw.factId === null || (typeof raw.factId === "string" && UUID_RE.test(raw.factId))) ? { factId: raw.factId as string | null } : "send {factId} (a bank row's id, or null)");

const ids = ["id", "mid", "cid", "pid"];

/** This event, once it is shared. */
async function ownerEvent(c: Context<AppType>, id: string): Promise<OwnerCalls> {
  if (!(await infoOf(st(c), id))) throw new GroupError("No such event.");
  if (!(await sharedIds(st(c).db)).includes(id)) throw new GroupError("Share the event first.");
  return eventOf(c.env.host.event(id), c.env.id);
}

/** The owner's member id in the event (writes by the owner are logged as them). */
const ownerMember = (g: Group) => g.members.find((m) => m.isOwner)!.id;

/** Your part of the event on your bank rows, now (the engine's groups step; it also runs with every import). */
const syncRows = (store: LedgerStore) => store.step("groups").catch((e: Error) => ({ error: e.message }));

/**
 * One of your bank rows, checked for an event: money out for a cost (or for paying a friend), money in from a
 * friend. A row split with people row by row stays out: its people are in your debts already. One line is in one event.
 */
async function bankRow(c: Context<AppType>, event: string, factId: string, sign: 1 | -1) {
  const l = viewOf(await st(c).store.load());
  const t = l.rows.find((r) => r.id === factId);
  if (!t || t.amountHome == null) throw new GroupError("No such bank row.");
  if (Math.sign(t.amountHome) !== sign) throw new GroupError(sign < 0 ? "Pick money that went out." : "Pick money that came in.");
  if (l.debts.some((d) => d.txnId === factId)) throw new GroupError("This row is already split with people (or owed by someone). Take that off first.");
  const others = (await sharedIds(st(c).db)).filter((id) => id !== event);
  const taken = (await Promise.all(others.map((id) => eventOf(c.env.host.event(id), c.env.id).load()))).some((g) => [...g.costs, ...g.payments].some((x) => x.factId === factId));
  if (taken) throw new GroupError("That bank row is already part of a shared event.");
  return { id: t.id, cents: Math.abs(Math.round(t.amountHome * 100)), name: t.name, date: t.date };
}

/** GET /api/events/:id/group -> {group, links} (group is null until the event is shared). */
route(groupRoutes, "get", "/events/:id/group", { ids }, async (c, _in, id) => {
  if (!(await infoOf(st(c), id))) throw new GroupError("No such event.");
  if (!(await sharedIds(st(c).db)).includes(id)) return { group: null, links: [], scansThisWeek: 0 };
  const event = await ownerEvent(c, id);
  const [group, links, scansThisWeek] = await Promise.all([event.load(), event.links(), event.scansThisWeek()]);
  return { group, links, scansThisWeek };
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
  const info = await infoOf(st(c), id);
  if (!info) throw new GroupError("No such event.");
  const event = eventOf(c.env.host.event(id), c.env.id);
  await event.create(info, input.ownerName, input.count);
  // Written once the event is there: from now on the engine asks it for its costs.
  await st(c).db.query("insert into shared_events (event_id, told) values (?, ?) on conflict (event_id) do nothing", [id, json(info)]);
  return { group: await event.load() };
});

/**
 * POST /api/events/:id/links {days?, scansPerWeek?} -> {token}: a new link (shown once; only its hash is kept).
 * The page opens it as <share page>#<token>, so the secret never travels in a URL path or a log.
 */
route(groupRoutes, "post", "/events/:id/links", {
  ids,
  body: (raw: any) => {
    const days = raw?.days ?? null;
    if (days != null && (!Number.isInteger(days) || days < 1 || days > 365)) return "days must be 1 to 365";
    const scans = raw?.scansPerWeek ?? null;
    if (scans != null && (!Number.isInteger(scans) || scans < 0 || scans > 100)) return "scansPerWeek must be 0 to 100";
    return { days: days as number | null, scansPerWeek: scans as number | null };
  },
}, async (c, input, id) => {
  const event = await ownerEvent(c, id);
  const expiresAt = input.days ? new Date(Date.now() + input.days * 86_400_000).toISOString() : null;
  return { token: await event.createLink({ expiresAt, scansPerWeek: input.scansPerWeek ?? undefined }) };
});

/** POST /api/events/:id/lock -> the page stays readable but nobody can change it. DELETE opens it again. */
route(groupRoutes, "post", "/events/:id/lock", { ids }, async (c, _in, id) => ({ locked: await (await ownerEvent(c, id)).lockLinks(true) }));
route(groupRoutes, "delete", "/events/:id/lock", { ids }, async (c, _in, id) => ({ unlocked: await (await ownerEvent(c, id)).lockLinks(false) }));

/** DELETE /api/events/:id/links -> every link of the event stops working. */
route(groupRoutes, "delete", "/events/:id/links", { ids }, async (c, _in, id) => ({ revoked: await (await ownerEvent(c, id)).revokeLinks() }));

/** POST /api/events/:id/members {name} -> someone new joins (only costs added from now on include them). */
route(groupRoutes, "post", "/events/:id/members", { ids, body: (raw: any) => (typeof raw?.name === "string" ? { name: raw.name as string } : "name is required") }, async (c, input, id) => {
  const event = await ownerEvent(c, id);
  return { id: await event.addMember(input.name, ownerMember(await event.load())) };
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
}, async (c, input, id) => {
  const mid = c.req.param("mid")!;
  const event = await ownerEvent(c, id);
  if (input.personId && !(await st(c).people.get(input.personId))) throw new GroupError("No such person.");
  if (input.name !== undefined) await event.renameMember(mid, input.name, ownerMember(await event.load()));
  if (input.personId !== undefined || input.left !== undefined) await event.setMember(mid, { personId: input.personId, left: input.left });
  return { ok: true };
});

/** DELETE /api/events/:id/members/:mid -> only someone who took no part; anyone else can only leave. */
route(groupRoutes, "delete", "/events/:id/members/:mid", { ids }, async (c, _, id) => {
  await (await ownerEvent(c, id)).removeMember(c.req.param("mid")!);
  return { ok: true };
});

/**
 * POST /api/events/:id/costs {title, cents, paidBy, split, date?}
 * POST /api/events/:id/costs {factId, split, title?} -> one of your bank rows as a cost you paid (amount and day from the bank).
 */
route(groupRoutes, "post", "/events/:id/costs", {
  ids,
  body: (raw: any) => {
    if (raw?.factId === undefined) return costBody(true)(raw);
    if (typeof raw.factId !== "string" || !UUID_RE.test(raw.factId)) return "factId must be a bank row's id";
    if (!raw.split || typeof raw.split !== "object") return "split is required";
    if (raw.title !== undefined && typeof raw.title !== "string") return "title must be text";
    return { factId: raw.factId as string, split: raw.split, title: raw.title as string | undefined };
  },
}, async (c, input: any, id) => {
  const event = await ownerEvent(c, id);
  const me = ownerMember(await event.load());
  if (!input.factId) return { id: await event.addCost(input, me), rows: await syncRows(st(c)) };
  const row = await bankRow(c, id, input.factId, -1);
  const costId = await event.addCost({ title: input.title?.trim() || row.name.slice(0, 80) || "Cost", cents: row.cents, paidBy: me, split: input.split, date: row.date }, me, { factId: row.id });
  return { id: costId, rows: await syncRows(st(c)) };
});

/**
 * PUT /api/events/:id/costs/:cid/row {factId | null} -> this cost you paid is that bank row (or none).
 * PUT /api/events/:id/payments/:pid/row {factId | null} -> money between you and a friend is that bank row (or none).
 */
for (const part of ["cost", "payment"] as const) {
  const param = part === "cost" ? "cid" : "pid";
  route(groupRoutes, "put", `/events/:id/${part}s/:${param}/row`, { ids, body: factBody }, async (c, input, id) => {
    const xid = c.req.param(param)!;
    const event = await ownerEvent(c, id);
    const g = await event.load();
    const me = ownerMember(g);
    const cost = part === "cost" ? g.costs.find((k) => k.id === xid) : undefined;
    const payment = part === "payment" ? g.payments.find((k) => k.id === xid) : undefined;
    const x = cost ? { out: cost.paidBy, inn: null } : payment ? { out: payment.from, inn: payment.to } : null;
    if (!x) throw new GroupError(`no such ${part}`);
    if (x.out !== me && x.inn !== me) throw new GroupError(part === "cost" ? "Only a cost you paid can be one of your bank rows." : "Only money to or from you can be one of your bank rows.");
    await event.linkRow(part, xid, input.factId ? await bankRow(c, id, input.factId, x.inn === me ? 1 : -1) : null);
    return { rows: await syncRows(st(c)) };
  });
}

/** PATCH /api/events/:id/costs/:cid any of {title, cents, paidBy, split, date} */
route(groupRoutes, "patch", "/events/:id/costs/:cid", { ids, body: costBody(false) }, async (c, input, id) => {
  const event = await ownerEvent(c, id);
  await event.updateCost(c.req.param("cid")!, input, ownerMember(await event.load()));
  return { ok: true, rows: await syncRows(st(c)) };
});

route(groupRoutes, "delete", "/events/:id/costs/:cid", { ids }, async (c, _, id) => {
  const event = await ownerEvent(c, id);
  await event.deleteCost(c.req.param("cid")!, ownerMember(await event.load()));
  return { ok: true, rows: await syncRows(st(c)) };
});

/** POST /api/events/:id/payments {from, to, cents} -> money between two people (yours waits for your bank row). */
route(groupRoutes, "post", "/events/:id/payments", { ids, body: paymentBody }, async (c, input, id) => {
  const event = await ownerEvent(c, id);
  const pid = await event.addPayment(input, ownerMember(await event.load()));
  return { id: pid, rows: await syncRows(st(c)) };
});

route(groupRoutes, "delete", "/events/:id/payments/:pid", { ids }, async (c, _, id) => {
  const event = await ownerEvent(c, id);
  await event.deletePayment(c.req.param("pid")!, ownerMember(await event.load()));
  return { ok: true, rows: await syncRows(st(c)) };
});
