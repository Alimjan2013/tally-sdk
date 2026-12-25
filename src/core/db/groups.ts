/**
 * Shared events in Postgres (migration 0004_groups): members, costs, payments, the change log and share links.
 * The same functions serve the owner (a Db from asUser: every event of theirs) and a guest (a Db from asGuest:
 * one event, through the tally_guest role). Nothing here writes facts, judgments or things.
 */
import type { Db } from "./client";
import type { GroupsIO } from "../store";
import { costParts, groupBalances, settlePlan, type GroupCost, type GroupPayment, type GroupSplit, type MemberBalance, type Transfer } from "../group-split";
import { isDay, UUID } from "../util";

export interface GroupMember {
  id: string;
  name: string;
  isOwner: boolean;
  personId: string | null;
  left: boolean;
}

export interface GroupCostRow extends GroupCost {
  title: string;
  date: string;
  /** The owner's bank row this cost is, once matched. */
  factId: string | null;
  addedBy: string | null;
  /** Paid by the owner but no bank row yet: it waits, like a receipt, and moves none of the owner's money. */
  waiting: boolean;
}

export interface GroupPaymentRow extends GroupPayment {
  id: string;
  factId: string | null;
  addedBy: string | null;
  at: string;
  /** Money to or from the owner that no bank row shows yet. */
  waiting: boolean;
}

export interface GroupLogEntry {
  memberId: string | null;
  action: string;
  data: Record<string, unknown>;
  at: string;
}

export interface Group {
  eventId: string;
  members: GroupMember[];
  costs: GroupCostRow[];
  payments: GroupPaymentRow[];
  balances: MemberBalance[];
  /** A short way to settle. Only shown: it re-pairs people after any edit. */
  plan: Transfer[];
  log: GroupLogEntry[];
}

/** The database as a guest with a share link sees it: one event of one owner, through the tally_guest role. */
export function asGuest(db: Db, ownerId: string, eventId: string): Db {
  if (!UUID.test(ownerId) || !UUID.test(eventId)) throw new Error("bad id");
  const set = [
    { text: "select set_config('tally.user_id', $1, true)", params: [ownerId] },
    { text: "select set_config('tally.event_id', $1, true)", params: [eventId] },
    { text: "set local role tally_guest" },
  ];
  const n = set.length;
  return {
    user: `guest:${ownerId}:${eventId}`,
    query: async (text, params = []) => (await db.batch([...set, { text, params }]))[n]!,
    transaction: async (statements) => void (statements.length && (await db.batch([...set, ...statements]))),
    batch: async (statements) => (await db.batch([...set, ...statements])).slice(n),
  };
}

// ---------- share links ----------

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** A new link secret: 32 random bytes. Only its hash is stored. */
export const newShareToken = () => b64url(crypto.getRandomValues(new Uint8Array(32)));

export async function hashToken(token: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface SharedEvent {
  ownerId: string;
  eventId: string;
  canEdit: boolean;
  name: string;
  start: string | null;
  end: string | null;
  notes: string;
  currency: string;
}

/** The event a link opens, or null (unknown, revoked or expired). Runs as tally_guest: it can only call resolve_share. */
export async function resolveShare(root: Db, token: string): Promise<SharedEvent | null> {
  if (typeof token !== "string" || token.length < 20 || token.length > 100) return null;
  const [, rows] = await root.batch([{ text: "set local role tally_guest" }, { text: "select * from resolve_share($1)", params: [await hashToken(token)] }]);
  const r = rows?.[0];
  if (!r) return null;
  return { ownerId: r.owner_id, eventId: r.event_id, canEdit: !!r.can_edit, name: r.name, start: r.data?.start ?? null, end: r.data?.end ?? null, notes: r.data?.notes ?? "", currency: r.currency };
}

/** A new link for an event (owner only). Returns the secret once; it can't be read back. */
export async function createShareLink(owner: Db, eventId: string, o: { expiresAt?: string | null; canEdit?: boolean; scansPerWeek?: number } = {}): Promise<string> {
  const token = newShareToken();
  // A new link of a locked event is locked too.
  await owner.query(
    "insert into event_links (event_id, token_hash, can_edit, expires_at, scans_per_week) values ($1, $2, coalesce($3::boolean, not exists (select 1 from event_links where event_id = $1 and revoked_at is null and not can_edit)), $4, coalesce($5::int, 10))",
    [eventId, await hashToken(token), o.canEdit ?? null, o.expiresAt ?? null, o.scansPerWeek ?? null],
  );
  return token;
}

/** Every link of the event stops working. */
export async function revokeShareLinks(owner: Db, eventId: string): Promise<number> {
  const rows = await owner.query("update event_links set revoked_at = now() where event_id = $1 and revoked_at is null returning token_hash", [eventId]);
  return rows.length;
}

/** Lock (or open again) the event's page: links keep working, read-only. Returns how many links changed. */
export async function lockShareLinks(owner: Db, eventId: string, locked: boolean): Promise<number> {
  const rows = await owner.query("update event_links set can_edit = $2 where event_id = $1 and revoked_at is null returning token_hash", [eventId, !locked]);
  return rows.length;
}

export async function shareLinks(owner: Db, eventId: string): Promise<{ created: string; expiresAt: string | null; canEdit: boolean; scansPerWeek: number }[]> {
  const rows = await owner.query("select created_at, expires_at, can_edit, scans_per_week from event_links where event_id = $1 and revoked_at is null and (expires_at is null or expires_at > now()) order by created_at desc", [eventId]);
  return rows.map((r) => ({ created: new Date(r.created_at).toISOString(), expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null, canEdit: !!r.can_edit, scansPerWeek: Number(r.scans_per_week) }));
}

// ---------- receipt scans from a link ----------

/** Take one receipt scan from the link's weekly allowance (and the owner's daily one), as tally_guest. */
export async function useShareScan(root: Db, token: string, ownerPerDay: number): Promise<{ allowed: boolean; used: number; perWeek: number }> {
  const [, rows] = await root.batch([{ text: "set local role tally_guest" }, { text: "select * from use_share_scan($1, $2)", params: [await hashToken(token), ownerPerDay] }]);
  const r = rows?.[0] ?? {};
  return { allowed: !!r.allowed, used: Number(r.used ?? 0), perWeek: Number(r.per_week ?? 0) };
}

/** Scans the link has left this week. */
export async function shareScansLeft(root: Db, token: string): Promise<number> {
  const [, rows] = await root.batch([{ text: "set local role tally_guest" }, { text: "select share_scans_left($1) as n", params: [await hashToken(token)] }]);
  return Number(rows?.[0]?.n ?? 0);
}

/** Receipt scans friends made in the event over the last 7 days (owner). */
export async function scansThisWeek(owner: Db, eventId: string): Promise<number> {
  const [r] = await owner.query("select count(*)::int as n from share_scans where event_id = $1 and at > now() - interval '7 days'", [eventId]);
  return r.n;
}

// ---------- reading ----------

const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : String(d));
const day = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));

/** One event's members, costs, payments, balances and plan. With a guest Db, RLS already keeps it to that event. */
export async function loadGroup(db: Db, eventId: string): Promise<Group> {
  const [members, costs, payments, log] = await db.batch([
    { text: "select id, name, is_owner, person_id, left_at from group_members where event_id = $1 order by pos, created_at", params: [eventId] },
    { text: "select id, title, cents, paid_by, split, date, fact_id, added_by from group_costs where event_id = $1 and deleted_at is null order by date, created_at", params: [eventId] },
    { text: "select id, from_member, to_member, cents, fact_id, added_by, created_at from group_payments where event_id = $1 and deleted_at is null order by created_at", params: [eventId] },
    { text: "select member_id, action, data, at from group_log where event_id = $1 order by at desc, id desc limit 100", params: [eventId] },
  ]);
  const ms: GroupMember[] = members!.map((m) => ({ id: m.id, name: m.name, isOwner: !!m.is_owner, personId: m.person_id ?? null, left: !!m.left_at }));
  const owner = ms.find((m) => m.isOwner)?.id ?? null;
  const cs: GroupCostRow[] = costs!.map((c) => ({
    id: c.id, title: c.title, cents: Number(c.cents), paidBy: c.paid_by, split: c.split as GroupSplit, date: day(c.date),
    factId: c.fact_id ?? null, addedBy: c.added_by ?? null, waiting: c.paid_by === owner && !c.fact_id,
  }));
  const ps: GroupPaymentRow[] = payments!.map((p) => ({
    id: p.id, from: p.from_member, to: p.to_member, cents: Number(p.cents), factId: p.fact_id ?? null, addedBy: p.added_by ?? null, at: iso(p.created_at),
    waiting: (p.from_member === owner || p.to_member === owner) && !p.fact_id,
  }));
  const balances = groupBalances(ms.map((m) => m.id), cs, ps);
  return {
    eventId, members: ms, costs: cs, payments: ps, balances, plan: settlePlan(balances),
    log: log!.map((l) => ({ memberId: l.member_id ?? null, action: l.action, data: l.data ?? {}, at: iso(l.at) })),
  };
}

// ---------- writing (owner and guest alike) ----------

export class GroupError extends Error {}

const MAX_MEMBERS = 50;

const cleanName = (v: unknown, max: number, what: string) => {
  if (typeof v !== "string" || !v.trim() || v.trim().length > max) throw new GroupError(`${what} is required (max ${max} characters)`);
  return v.trim();
};

/** Check a cost against the event's members: who paid and who shares must be members; the parts must add up. */
function checkCost(g: Group, c: { cents: unknown; paidBy: unknown; split: unknown }): void {
  if (!Number.isInteger(c.cents) || (c.cents as number) <= 0 || (c.cents as number) > 100_000_000) throw new GroupError("cents must be a whole number above 0");
  const ids = new Set(g.members.map((m) => m.id));
  if (!ids.has(c.paidBy as string)) throw new GroupError("paidBy must be a member");
  const s = c.split as GroupSplit;
  if (!s || typeof s !== "object" || !["weights", "amounts", "items"].includes(s.by)) throw new GroupError("split.by must be weights, amounts or items");
  const used = s.by === "weights" ? Object.keys(s.weights ?? {}) : s.by === "amounts" ? Object.keys(s.amounts ?? {}) : (s.items ?? []).flatMap((i) => (Array.isArray(i?.members) ? i.members : []));
  if (s.by === "items" && (!Array.isArray(s.items) || s.items.length > 200 || s.items.some((i) => typeof i?.name !== "string" || i.name.length > 120))) throw new GroupError("items must be a list of { name, cents, members }");
  if (used.some((m) => !ids.has(m))) throw new GroupError("everyone in the split must be a member");
  try {
    costParts({ id: "check", cents: c.cents as number, paidBy: c.paidBy as string, split: s });
  } catch (e) {
    throw new GroupError((e as Error).message);
  }
}

const log = (eventId: string, memberId: string | null, action: string, data: Record<string, unknown>) => ({
  text: "insert into group_log (event_id, member_id, action, data) values ($1, $2, $3, $4)",
  params: [eventId, memberId, action, JSON.stringify(data)],
});

export async function addMember(db: Db, eventId: string, name: string, by: string | null, o: { isOwner?: boolean; personId?: string | null } = {}): Promise<string> {
  const n = cleanName(name, 60, "name");
  const id = crypto.randomUUID();
  const [pos] = await db.query("select coalesce(max(pos), -1) + 1 as p, count(*)::int as n from group_members where event_id = $1", [eventId]);
  if (pos.n >= MAX_MEMBERS) throw new GroupError(`an event has at most ${MAX_MEMBERS} people`);
  await db.transaction([
    // A guest may only write the columns the page uses (migration 0006), so the owner's ones go in only when set.
    o.isOwner || o.personId
      ? { text: "insert into group_members (event_id, id, name, is_owner, person_id, pos) values ($1, $2, $3, $4, $5, $6)", params: [eventId, id, n, !!o.isOwner, o.personId ?? null, Number(pos.p)] }
      : { text: "insert into group_members (event_id, id, name, pos) values ($1, $2, $3, $4)", params: [eventId, id, n, Number(pos.p)] },
    log(eventId, by, "member.add", { id, name: n }),
  ]);
  return id;
}

export async function renameMember(db: Db, eventId: string, id: string, name: string, by: string | null): Promise<void> {
  const n = cleanName(name, 60, "name");
  const r = await db.query("update group_members set name = $3 where event_id = $1 and id = $2 returning id", [eventId, id, n]);
  if (!r.length) throw new GroupError("no such member");
  await db.query(log(eventId, by, "member.rename", { id, name: n }).text, log(eventId, by, "member.rename", { id, name: n }).params);
}

export interface CostInput {
  title: string;
  cents: number;
  paidBy: string;
  split: GroupSplit;
  date?: string;
}

export async function addCost(db: Db, eventId: string, input: CostInput, by: string | null, o: { factId?: string | null } = {}): Promise<string> {
  const g = await loadGroup(db, eventId);
  const title = cleanName(input.title, 80, "title");
  checkCost(g, input);
  if (input.date != null && !isDay(input.date)) throw new GroupError("date must be a day that exists, as YYYY-MM-DD");
  const id = crypto.randomUUID();
  await db.transaction([
    o.factId
      ? { text: "insert into group_costs (event_id, id, title, cents, paid_by, split, date, fact_id, added_by) values ($1, $2, $3, $4, $5, $6, coalesce($7::date, current_date), $8, $9)", params: [eventId, id, title, input.cents, input.paidBy, JSON.stringify(input.split), input.date ?? null, o.factId, by] }
      : { text: "insert into group_costs (event_id, id, title, cents, paid_by, split, date, added_by) values ($1, $2, $3, $4, $5, $6, coalesce($7::date, current_date), $8)", params: [eventId, id, title, input.cents, input.paidBy, JSON.stringify(input.split), input.date ?? null, by] },
    log(eventId, by, "cost.add", { id, title, cents: input.cents }),
  ]);
  return id;
}

export async function updateCost(db: Db, eventId: string, id: string, input: Partial<CostInput>, by: string | null): Promise<void> {
  const g = await loadGroup(db, eventId);
  const cur = g.costs.find((c) => c.id === id);
  if (!cur) throw new GroupError("no such cost");
  // A cost that is the owner's bank row keeps the bank's amount and payer.
  if (cur.factId && (input.cents != null && input.cents !== cur.cents || input.paidBy != null && input.paidBy !== cur.paidBy)) throw new GroupError("this cost is a bank row: its amount and payer come from the bank");
  const next = { title: input.title != null ? cleanName(input.title, 80, "title") : cur.title, cents: input.cents ?? cur.cents, paidBy: input.paidBy ?? cur.paidBy, split: input.split ?? cur.split, date: input.date ?? cur.date };
  checkCost(g, next);
  if (!isDay(next.date)) throw new GroupError("date must be a day that exists, as YYYY-MM-DD");
  // Changed by someone else, it is no longer what the owner wrote down (their own costs are linked to their bank by themselves).
  const owner = g.members.find((m) => m.isOwner)?.id;
  const addedBy = cur.addedBy === owner && by !== owner ? by : cur.addedBy;
  await db.transaction([
    { text: "update group_costs set title = $3, cents = $4, paid_by = $5, split = $6, date = $7, added_by = $8, updated_at = now() where event_id = $1 and id = $2", params: [eventId, id, next.title, next.cents, next.paidBy, JSON.stringify(next.split), next.date, addedBy] },
    log(eventId, by, "cost.edit", { id, title: next.title, cents: next.cents, before: { title: cur.title, cents: cur.cents } }),
  ]);
}

export async function deleteCost(db: Db, eventId: string, id: string, by: string | null): Promise<void> {
  const r = await db.query("update group_costs set deleted_at = now() where event_id = $1 and id = $2 and deleted_at is null returning title, cents", [eventId, id]);
  if (!r.length) throw new GroupError("no such cost");
  const l = log(eventId, by, "cost.delete", { id, title: r[0].title, cents: Number(r[0].cents) });
  await db.query(l.text, l.params);
}

/**
 * Money one member gave another. Between two friends it settles at once; to or from the owner it waits for
 * the owner's bank row (the bank is the only thing that moves the owner's money).
 */
export async function addPayment(db: Db, eventId: string, p: { from: string; to: string; cents: number }, by: string | null, o: { factId?: string | null } = {}): Promise<string> {
  const g = await loadGroup(db, eventId);
  const ids = new Set(g.members.map((m) => m.id));
  if (!ids.has(p.from) || !ids.has(p.to) || p.from === p.to) throw new GroupError("from and to must be two members");
  if (!Number.isInteger(p.cents) || p.cents <= 0 || p.cents > 100_000_000) throw new GroupError("cents must be a whole number above 0");
  // A page that was open before the money arrived still offers "paid": the same payment must not count twice.
  const owes = -(g.balances.find((b) => b.member === p.from)?.net ?? 0);
  if (!o.factId && owes < p.cents && g.payments.some((x) => x.from === p.from && x.to === p.to && x.cents === p.cents)) throw new GroupError("This payment is already written down.");
  const id = crypto.randomUUID();
  await db.transaction([
    o.factId
      ? { text: "insert into group_payments (event_id, id, from_member, to_member, cents, fact_id, added_by) values ($1, $2, $3, $4, $5, $6, $7)", params: [eventId, id, p.from, p.to, p.cents, o.factId, by] }
      : { text: "insert into group_payments (event_id, id, from_member, to_member, cents, added_by) values ($1, $2, $3, $4, $5, $6)", params: [eventId, id, p.from, p.to, p.cents, by] },
    log(eventId, by, "payment.add", { id, ...p }),
  ]);
  return id;
}

export async function deletePayment(db: Db, eventId: string, id: string, by: string | null): Promise<void> {
  const r = await db.query("update group_payments set deleted_at = now() where event_id = $1 and id = $2 and deleted_at is null and fact_id is null returning cents", [eventId, id]);
  if (!r.length) throw new GroupError("no such payment (a payment your bank shows can't be removed here)");
  const l = log(eventId, by, "payment.delete", { id });
  await db.query(l.text, l.params);
}

// ---------- owner only ----------

/** Start sharing an event: the owner becomes its first member, plus `count - 1` placeholders friends rename. */
export async function startGroup(owner: Db, eventId: string, ownerName: string, count: number): Promise<void> {
  if (!Number.isInteger(count) || count < 1 || count > 50) throw new GroupError("count must be 1 to 50");
  const has = await owner.query("select 1 from group_members where event_id = $1 limit 1", [eventId]);
  if (has.length) return;
  await addMember(owner, eventId, ownerName, null, { isOwner: true });
  for (let i = 2; i <= count; i++) await addMember(owner, eventId, `Person ${i}`, null);
}

export async function setMember(owner: Db, eventId: string, id: string, set: { personId?: string | null; left?: boolean }): Promise<void> {
  const r = await owner.query(
    "update group_members set person_id = case when $3 then $4::uuid else person_id end, left_at = case when $5::boolean is null then left_at when $5 then coalesce(left_at, now()) else null end where event_id = $1 and id = $2 returning id",
    [eventId, id, set.personId !== undefined, set.personId ?? null, set.left ?? null],
  );
  if (!r.length) throw new GroupError("no such member");
}

/** Remove a member who is in no cost and no payment, deleted ones included (they still name them). Someone who took part can only leave. */
export async function removeMember(owner: Db, eventId: string, id: string): Promise<void> {
  const g = await loadGroup(owner, eventId);
  const m = g.members.find((x) => x.id === id);
  if (!m) throw new GroupError("no such member");
  if (m.isOwner) throw new GroupError("the owner stays in their event");
  const b = g.balances.find((x) => x.member === id);
  const used = g.costs.some((c) => c.paidBy === id) || (b && (b.share || b.paid)) || g.payments.some((p) => p.from === id || p.to === id);
  const [gone] = await owner.query(
    "select exists (select 1 from group_costs where event_id = $1 and (paid_by = $2 or added_by = $2)) or exists (select 1 from group_payments where event_id = $1 and (from_member = $2 or to_member = $2 or added_by = $2)) as yes",
    [eventId, id],
  );
  if (used || gone.yes) throw new GroupError("this person took part: mark them as left instead");
  await owner.transaction([{ text: "delete from group_members where event_id = $1 and id = $2", params: [eventId, id] }, log(eventId, null, "member.remove", { id, name: m.name })]);
}

/** Say which of the owner's bank rows a cost or payment is (null: none). The bank's amount wins; without the row, the amount written down is back. */
export async function linkRow(owner: Db, eventId: string, part: "cost" | "payment", id: string, fact: { id: string; cents: number } | null): Promise<void> {
  const table = part === "cost" ? "group_costs" : "group_payments";
  if (fact) {
    const taken = await owner.batch([
      { text: "select 1 from group_costs where fact_id = $1 and deleted_at is null and id <> $2", params: [fact.id, id] },
      { text: "select 1 from group_payments where fact_id = $1 and deleted_at is null and id <> $2", params: [fact.id, id] },
    ]);
    if (taken.some((r) => r.length)) throw new GroupError("That bank row is already part of a shared event.");
  }
  const [cur] = await owner.query(
    `select fact_id, cents, (select data ->> 'was' from group_log g where g.event_id = $1 and action = $3 and data ->> 'id' = $2 order by at desc, id desc limit 1) as was
     from ${table} where event_id = $1 and id::text = $2 and deleted_at is null`,
    [eventId, id, `${part}.bank`],
  );
  if (!cur) throw new GroupError(`no such ${part}`);
  // The amount before any bank row, also when one row takes another's place. (A cost made from a row has none.)
  const was = cur.fact_id ? (cur.was == null ? null : Number(cur.was)) : Number(cur.cents);
  const r = await owner.query(
    `update ${table} set fact_id = $3, cents = coalesce($4, cents)${part === "cost" ? ", updated_at = now()" : ""} where event_id = $1 and id = $2 and deleted_at is null returning id`,
    [eventId, id, fact?.id ?? null, fact?.cents ?? was],
  );
  if (!r.length) throw new GroupError(`no such ${part}`);
  const l = log(eventId, null, fact ? `${part}.bank` : `${part}.unbank`, { id, ...(fact && was != null ? { was } : {}) });
  await owner.query(l.text, l.params);
}

// ---------- the engine's view (core/steps/groups.ts) ----------

/** Every shared event of the owner, and a way to write back which bank row a cost or payment is. */
export function groupsIO(owner: Db): GroupsIO {
  return {
    async load() {
      const ids = (await owner.query("select distinct event_id from group_members")).map((r) => r.event_id as string);
      return Promise.all(ids.map(async (id) => {
        const g = await loadGroup(owner, id);
        return { eventId: g.eventId, members: g.members, costs: g.costs, payments: g.payments };
      }));
    },
    async save(links, created) {
      const statements = [
        // The bank's amount wins (an exact match already has it; a cost can't keep a different amount than its row).
        ...links.map((k) => k.part === "cost"
          ? { text: "update group_costs set fact_id = $3, cents = $4, updated_at = now() where event_id = $1 and id = $2 and fact_id is null", params: [k.eventId, k.id, k.factId, k.cents] }
          : { text: "update group_payments set fact_id = $3, cents = $4 where event_id = $1 and id = $2 and fact_id is null", params: [k.eventId, k.id, k.factId, k.cents] }),
        ...links.map((k) => log(k.eventId, null, `${k.part}.bank`, { id: k.id })),
        ...created.flatMap((n) => {
          const id = crypto.randomUUID();
          return [
            { text: "insert into group_payments (event_id, id, from_member, to_member, cents, fact_id) values ($1, $2, $3, $4, $5, $6)", params: [n.eventId, id, n.from, n.to, n.cents, n.factId] },
            log(n.eventId, null, "payment.bank", { id, from: n.from, to: n.to, cents: n.cents }),
          ];
        }),
      ];
      if (statements.length) await owner.transaction(statements);
    },
  };
}
