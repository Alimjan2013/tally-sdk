/**
 * One shared event in its own SQLite database: people, costs, payments, the change log and share links. The owner's
 * ledger and a guest with a link call the same functions; what only one of them may do is decided in server/event.ts.
 */
import { groupBalances, settlePlan } from "../core/group-split";
import {
  checkCost, cleanName, GroupError, MAX_MEMBERS,
  type CostInput, type EventInfo, type Group, type GroupCostRow, type GroupMember, type GroupPaymentRow, type PaymentInput, type ShareLink,
} from "../core/shared-event";
import type { GroupLink, NewGroupPayment } from "../core/steps/groups";
import { hashToken, newToken } from "../core/tokens";
import { isDay } from "../core/util";
import { json, now, parsed, type Db, type Statement } from "./db";
import { migrate, stepsIn } from "./migrate";
import { EVENT } from "./schema";

export type EventStore = ReturnType<typeof eventStore>;

/** The event in this database, or null when nobody made one here. Then nothing is written: anyone can ask for an id they made up. */
export async function openEvent(db: Db, id: string): Promise<EventStore | null> {
  if ((await stepsIn(db)) === null) return null;
  await migrate(db, EVENT);
  return eventStore(db, id);
}

/** Makes the event for this ledger, with its owner as the first member plus `count - 1` places friends rename. Nothing when it is there already. */
export async function createEventIn(db: Db, id: string, ledger: string, info: EventInfo, ownerName: string, count: number): Promise<EventStore> {
  if (!Number.isInteger(count) || count < 1 || count > MAX_MEMBERS) throw new GroupError(`count must be 1 to ${MAX_MEMBERS}`);
  const names = [cleanName(ownerName, 60, "name"), ...Array.from({ length: count - 1 }, (_, i) => `Person ${i + 2}`)];
  await migrate(db, EVENT);
  const store = eventStore(db, id);
  if (await store.about()) return store;
  await db.batch([
    { text: "insert into event (one, ledger, name, starts, ends, notes, currency) values (1, ?, ?, ?, ?, ?, ?)", params: [ledger, info.name, info.start, info.end, info.notes, info.currency] },
    ...names.flatMap((name, i) => newMember(crypto.randomUUID(), name, null, { isOwner: i === 0 })),
  ]);
  return store;
}

const log = (by: string | null, action: string, data: Record<string, unknown>): Statement => ({ text: "insert into log (member_id, action, data, at) values (?, ?, ?, ?)", params: [by, action, json(data), now()] });

const newMember = (id: string, name: string, by: string | null, o: { isOwner?: boolean; personId?: string | null } = {}): Statement[] => [
  { text: "insert into members (id, name, is_owner, person_id, created_at) values (?, ?, ?, ?, ?)", params: [id, name, o.isOwner ? 1 : 0, o.personId ?? null, now()] },
  log(by, "member.add", { id, name }),
];

const DAY = 86_400_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const OPEN_LINK = "revoked_at is null and (expires_at is null or expires_at > ?)";

function eventStore(db: Db, eventId: string) {
  /** Its people, costs, payments, balances, a way to settle and the last changes. */
  async function load(): Promise<Group> {
    const [members, costs, payments, changes] = await db.batch([
      { text: "select * from members order by seq" },
      { text: "select * from costs where deleted_at is null order by date, seq" },
      { text: "select * from payments where deleted_at is null order by seq" },
      { text: "select member_id, action, data, at from log order by seq desc limit 100" },
    ]);
    const ms: GroupMember[] = members!.map((m) => ({ id: m.id, name: m.name, isOwner: !!m.is_owner, personId: m.person_id, left: !!m.left_at }));
    const owner = ms.find((m) => m.isOwner)?.id ?? null;
    const cs: GroupCostRow[] = costs!.map((c) => ({ id: c.id, title: c.title, cents: c.cents, paidBy: c.paid_by, split: parsed(c.split), date: c.date, factId: c.fact_id, addedBy: c.added_by, waiting: c.paid_by === owner && !c.fact_id }));
    const ps: GroupPaymentRow[] = payments!.map((p) => ({ id: p.id, from: p.from_member, to: p.to_member, cents: p.cents, factId: p.fact_id, addedBy: p.added_by, at: p.created_at, waiting: (p.from_member === owner || p.to_member === owner) && !p.fact_id }));
    const balances = groupBalances(ms.map((m) => m.id), cs, ps);
    return { eventId, members: ms, costs: cs, payments: ps, balances, plan: settlePlan(balances), log: changes!.map((l) => ({ memberId: l.member_id, action: l.action, data: parsed(l.data), at: l.at })) };
  }

  /** Runs a statement that has to find its row, and the log line with it. */
  async function change(statement: Statement, entry: Statement, missing: string) {
    const [rows] = await db.batch([statement, entry]);
    if (rows!.length) return;
    throw new GroupError(missing);
  }
  const member = async (id: string) => {
    const [m] = await db.query("select * from members where id = ?", [id]);
    if (!m) throw new GroupError("no such member");
    return m;
  };

  return {
    load,

    /** Whose event it is and what its page says about it, or null before it is made. */
    async about(): Promise<(EventInfo & { ledger: string; closed: boolean }) | null> {
      const [e] = await db.query("select * from event");
      return e ? { ledger: e.ledger, name: e.name, start: e.starts, end: e.ends, notes: e.notes, currency: e.currency, closed: !!e.closed_at } : null;
    },
    /** `info` null: the owner deleted the event, so no link opens it any more. */
    async tell(info: EventInfo | null): Promise<void> {
      if (info) await db.query("update event set name = ?, starts = ?, ends = ?, notes = ?, currency = ?, closed_at = null", [info.name, info.start, info.end, info.notes, info.currency]);
      else await db.query("update event set closed_at = coalesce(closed_at, ?)", [now()]);
    },

    // ---------- people ----------
    async addMember(name: string, by: string | null, o: { personId?: string | null } = {}): Promise<string> {
      const clean = cleanName(name, 60, "name");
      const [{ n }] = await db.query("select count(*) as n from members");
      if (n >= MAX_MEMBERS) throw new GroupError(`an event has at most ${MAX_MEMBERS} people`);
      const id = crypto.randomUUID();
      await db.batch(newMember(id, clean, by, o));
      return id;
    },
    async renameMember(id: string, name: string, by: string | null): Promise<void> {
      const clean = cleanName(name, 60, "name");
      await member(id);
      await change({ text: "update members set name = ? where id = ? returning id", params: [clean, id] }, log(by, "member.rename", { id, name: clean }), "no such member");
    },
    /** Which of the owner's people a member is, and whether they left. */
    async setMember(id: string, set: { personId?: string | null; left?: boolean }): Promise<void> {
      const m = await member(id);
      const left = set.left === undefined ? m.left_at : set.left ? (m.left_at ?? now()) : null;
      await db.query("update members set person_id = ?, left_at = ? where id = ?", [set.personId === undefined ? m.person_id : set.personId, left, id]);
    },
    /** Only someone in no cost and no payment, deleted ones included (they still name them). Someone who took part can only leave. */
    async removeMember(id: string): Promise<void> {
      const m = await member(id);
      if (m.is_owner) throw new GroupError("the owner stays in their event");
      const b = (await load()).balances.find((x) => x.member === id);
      const [gone] = await db.query("select exists (select 1 from costs where ? in (paid_by, added_by)) or exists (select 1 from payments where ? in (from_member, to_member, added_by)) as yes", [id, id]);
      if (b?.share || b?.paid || gone.yes) throw new GroupError("this person took part: mark them as left instead");
      await db.batch([{ text: "delete from members where id = ?", params: [id] }, log(null, "member.remove", { id, name: m.name })]);
    },

    // ---------- costs ----------
    async addCost(input: CostInput, by: string | null, o: { factId?: string | null } = {}): Promise<string> {
      const title = cleanName(input.title, 80, "title");
      checkCost(await load(), input);
      if (input.date != null && !isDay(input.date)) throw new GroupError("date must be a day that exists, as YYYY-MM-DD");
      const id = crypto.randomUUID();
      await db.batch([
        {
          text: "insert into costs (id, title, cents, paid_by, split, date, fact_id, added_by, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          params: [id, title, input.cents, input.paidBy, json(input.split), input.date ?? now().slice(0, 10), o.factId ?? null, by, now()],
        },
        log(by, "cost.add", { id, title, cents: input.cents }),
      ]);
      return id;
    },
    async updateCost(id: string, input: Partial<CostInput>, by: string | null): Promise<void> {
      const g = await load();
      const cur = g.costs.find((c) => c.id === id);
      if (!cur) throw new GroupError("no such cost");
      // A cost that is the owner's bank row keeps the bank's amount and payer.
      if (cur.factId && ((input.cents != null && input.cents !== cur.cents) || (input.paidBy != null && input.paidBy !== cur.paidBy))) throw new GroupError("this cost is a bank row: its amount and payer come from the bank");
      const next = { title: input.title != null ? cleanName(input.title, 80, "title") : cur.title, cents: input.cents ?? cur.cents, paidBy: input.paidBy ?? cur.paidBy, split: input.split ?? cur.split, date: input.date ?? cur.date };
      checkCost(g, next);
      if (!isDay(next.date)) throw new GroupError("date must be a day that exists, as YYYY-MM-DD");
      // Changed by someone else, it is no longer what the owner wrote down (their own costs are linked to their bank by themselves).
      const owner = g.members.find((m) => m.isOwner)?.id;
      const addedBy = cur.addedBy === owner && by !== owner ? by : cur.addedBy;
      await change(
        { text: "update costs set title = ?, cents = ?, paid_by = ?, split = ?, date = ?, added_by = ? where id = ? returning id", params: [next.title, next.cents, next.paidBy, json(next.split), next.date, addedBy, id] },
        log(by, "cost.edit", { id, title: next.title, cents: next.cents, before: { title: cur.title, cents: cur.cents } }),
        "no such cost",
      );
    },
    async deleteCost(id: string, by: string | null): Promise<void> {
      const [c] = await db.query("update costs set deleted_at = ? where id = ? and deleted_at is null returning title, cents", [now(), id]);
      if (!c) throw new GroupError("no such cost");
      await db.batch([log(by, "cost.delete", { id, title: c.title, cents: c.cents })]);
    },

    // ---------- payments ----------
    /**
     * Money one member gave another. Between two friends it settles at once; to or from the owner it waits for
     * the owner's bank row (the bank is the only thing that moves the owner's money).
     */
    async addPayment(p: PaymentInput, by: string | null, o: { factId?: string | null } = {}): Promise<string> {
      const g = await load();
      const ids = new Set(g.members.map((m) => m.id));
      if (!ids.has(p.from) || !ids.has(p.to) || p.from === p.to) throw new GroupError("from and to must be two members");
      if (!Number.isInteger(p.cents) || p.cents <= 0 || p.cents > 100_000_000) throw new GroupError("cents must be a whole number above 0");
      // A page that was open before the money arrived still offers "paid": the same payment must not count twice.
      const owes = -(g.balances.find((b) => b.member === p.from)?.net ?? 0);
      if (!o.factId && owes < p.cents && g.payments.some((x) => x.from === p.from && x.to === p.to && x.cents === p.cents)) throw new GroupError("This payment is already written down.");
      const id = crypto.randomUUID();
      await db.batch([
        { text: "insert into payments (id, from_member, to_member, cents, fact_id, added_by, created_at) values (?, ?, ?, ?, ?, ?, ?)", params: [id, p.from, p.to, p.cents, o.factId ?? null, by, now()] },
        log(by, "payment.add", { id, from: p.from, to: p.to, cents: p.cents }),
      ]);
      return id;
    },
    async deletePayment(id: string, by: string | null): Promise<void> {
      const [p] = await db.query("update payments set deleted_at = ? where id = ? and deleted_at is null and fact_id is null returning id", [now(), id]);
      if (!p) throw new GroupError("no such payment (a payment your bank shows can't be removed here)");
      await db.batch([log(by, "payment.delete", { id })]);
    },

    // ---------- the owner's bank lines ----------
    /** Say which of the owner's bank rows a cost or payment is (null: none). The bank's amount wins; without the row, the amount written down is back. */
    async linkRow(part: "cost" | "payment", id: string, fact: { id: string; cents: number } | null): Promise<void> {
      const table = part === "cost" ? "costs" : "payments";
      if (fact) {
        const taken = await db.query("select id from costs where fact_id = ? and deleted_at is null union all select id from payments where fact_id = ? and deleted_at is null", [fact.id, fact.id]);
        if (taken.some((r) => r.id !== id)) throw new GroupError("That bank row is already part of a shared event.");
      }
      const [cur] = await db.query(
        `select fact_id, cents, (select json_extract(data, '$.was') from log where action = ? and json_extract(data, '$.id') = ? order by seq desc limit 1) as was from ${table} where id = ? and deleted_at is null`,
        [`${part}.bank`, id, id],
      );
      if (!cur) throw new GroupError(`no such ${part}`);
      // The amount before any bank row, also when one row takes another's place. (A cost made from a row has none.)
      const was = cur.fact_id ? cur.was : cur.cents;
      await db.batch([
        { text: `update ${table} set fact_id = ?, cents = ? where id = ? and deleted_at is null`, params: [fact?.id ?? null, fact?.cents ?? was ?? cur.cents, id] },
        log(null, fact ? `${part}.bank` : `${part}.unbank`, { id, ...(fact && was != null ? { was } : {}) }),
      ]);
    },
    /** What the engine found by itself (core/steps/groups.ts). Twice is once: a cost that has its row keeps it, and a row makes one payment. */
    async saveLinks(links: Omit<GroupLink, "eventId">[], created: Omit<NewGroupPayment, "eventId">[]): Promise<void> {
      const g = await load();
      const open = new Set([...g.costs, ...g.payments].filter((x) => !x.factId).map((x) => x.id));
      const used = new Set([...g.costs, ...g.payments].map((x) => x.factId));
      const statements = [
        // The bank's amount wins (an exact match already has it; a cost can't keep a different amount than its row).
        ...links.filter((k) => open.has(k.id) && !used.has(k.factId)).flatMap((k) => [
          { text: `update ${k.part === "cost" ? "costs" : "payments"} set fact_id = ?, cents = ? where id = ? and fact_id is null`, params: [k.factId, k.cents, k.id] },
          log(null, `${k.part}.bank`, { id: k.id }),
        ]),
        ...created.filter((n) => !used.has(n.factId)).flatMap((n) => {
          const id = crypto.randomUUID();
          return [
            { text: "insert into payments (id, from_member, to_member, cents, fact_id, created_at) values (?, ?, ?, ?, ?, ?)", params: [id, n.from, n.to, n.cents, n.factId, now()] },
            log(null, "payment.bank", { id, from: n.from, to: n.to, cents: n.cents }),
          ];
        }),
      ];
      if (statements.length) await db.batch(statements);
    },

    // ---------- links ----------
    /** A new link. Returns the secret once; it can't be read back. A new link of a locked event is locked too. */
    async createLink(o: { expiresAt?: string | null; canEdit?: boolean; scansPerWeek?: number } = {}): Promise<string> {
      const token = newToken(eventId);
      const [{ locked }] = await db.query("select exists (select 1 from links where revoked_at is null and can_edit = 0) as locked");
      await db.query("insert into links (token_hash, can_edit, expires_at, scans_per_week, created_at) values (?, ?, ?, ?, ?)", [await hashToken(token), (o.canEdit ?? !locked) ? 1 : 0, o.expiresAt ?? null, o.scansPerWeek ?? 10, now()]);
      return token;
    },
    /** Every link of the event stops working. */
    revokeLinks: async (): Promise<number> => (await db.query("update links set revoked_at = ? where revoked_at is null returning token_hash", [now()])).length,
    /** Lock (or open again) the event's page: links keep working, read-only. Returns how many links there are. */
    lockLinks: async (locked: boolean): Promise<number> => (await db.query("update links set can_edit = ? where revoked_at is null returning token_hash", [locked ? 0 : 1])).length,
    async links(): Promise<ShareLink[]> {
      const rows = await db.query(`select * from links where ${OPEN_LINK} order by created_at desc, rowid desc`, [now()]);
      return rows.map((r) => ({ created: r.created_at, expiresAt: r.expires_at, canEdit: !!r.can_edit, scansPerWeek: r.scans_per_week }));
    },
    /** What a link may do, or null: unknown, revoked or too old. */
    async openLink(token: string): Promise<{ hash: string; canEdit: boolean; scansPerWeek: number } | null> {
      const hash = await hashToken(token);
      const [r] = await db.query(`select * from links where token_hash = ? and ${OPEN_LINK}`, [hash, now()]);
      return r ? { hash, canEdit: !!r.can_edit, scansPerWeek: r.scans_per_week } : null;
    },

    // ---------- limits ----------
    /** Changes since a moment, everyone's together. */
    changesSince: async (at: string): Promise<number> => (await db.query("select count(*) as n from log where at > ?", [at]))[0]!.n,
    /** Receipts read from one link, or from all of them, over the last 7 days. */
    scansThisWeek: async (hash?: string): Promise<number> => (await db.query(`select count(*) as n from scans where at > ?${hash ? " and token_hash = ?" : ""}`, [ago(7 * DAY), ...(hash ? [hash] : [])]))[0]!.n,
    /** Takes one receipt from the link's week, or says no. */
    async takeScan(link: { hash: string; scansPerWeek: number }): Promise<{ allowed: boolean; left: number }> {
      const took = await db.query("insert into scans (token_hash, at) select ?, ? where (select count(*) from scans where token_hash = ? and at > ?) < ? returning at", [link.hash, now(), link.hash, ago(7 * DAY), link.scansPerWeek]);
      const [{ n }] = await db.query("select count(*) as n from scans where token_hash = ? and at > ?", [link.hash, ago(7 * DAY)]);
      return { allowed: took.length > 0, left: Math.max(0, link.scansPerWeek - n) };
    },
    note: async (by: string | null, action: string, data: Record<string, unknown>): Promise<void> => void (await db.batch([log(by, action, data)])),
  };
}
