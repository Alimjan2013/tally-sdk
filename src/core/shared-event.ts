/**
 * A shared event: friends add their own costs to one event through a link, with no account. Kept apart from the books on
 * purpose: a friend's cost is never a bank line, so nothing here can reach the ledger, its reports or its history.
 * The owner's own money still comes only from bank lines (`factId`).
 */
import { costParts, type GroupCost, type GroupPayment, type GroupSplit, type MemberBalance, type Transfer } from "./group-split";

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

/** What the event's page says about the event itself; its owner's ledger keeps it. */
export interface EventInfo {
  name: string;
  start: string | null;
  end: string | null;
  notes: string;
  currency: string;
}

export interface CostInput {
  title: string;
  cents: number;
  paidBy: string;
  split: GroupSplit;
  date?: string;
}

export interface PaymentInput {
  from: string;
  to: string;
  cents: number;
}

export interface ShareLink {
  created: string;
  expiresAt: string | null;
  canEdit: boolean;
  scansPerWeek: number;
}

export class GroupError extends Error {}

export const MAX_MEMBERS = 50;

export const cleanName = (v: unknown, max: number, what: string) => {
  if (typeof v !== "string" || !v.trim() || v.trim().length > max) throw new GroupError(`${what} is required (max ${max} characters)`);
  return v.trim();
};

/** Check a cost against the event's members: who paid and who shares must be members; the parts must add up. */
export function checkCost(g: Group, c: { cents: unknown; paidBy: unknown; split: unknown }): void {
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
