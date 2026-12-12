/**
 * Related rows: payments that belong together (a gift and its paybacks, a shared bill). A group is
 * only a name, a date and notes; it says what the rows cost you together, nothing more.
 * Trips are tags (trips.ts) and what people owe you is the debts ledger (debts.ts), so a group
 * holds no "your part" and no "owed to you".
 */
import { r2 } from "./util";
import { defineEntity, f } from "./db/entity";
import { isExpense, isPayback, myAmount, type Txn } from "./report";

export interface Group {
  id: string;
  name: string;
  date: string | null;
  notes: string;
}

export interface GroupSummary extends Group {
  /** Your share of what was paid (expenses linked to the group). Positive. */
  paid: number;
  /** Paybacks linked to the group. Positive. */
  paidBack: number;
  /** paid − paidBack: what the rows have cost you together. */
  netCost: number;
  rows: Pick<Txn, "id" | "date" | "name" | "account" | "amountEur" | "kind">[];
}


export function summarizeGroup(g: Group, rows: Txn[]): GroupSummary {
  let paid = 0;
  let paidBack = 0;
  for (const t of rows) {
    if (isExpense(t)) paid -= myAmount(t);
    else if (isPayback(t)) paidBack += myAmount(t);
  }
  return {
    ...g,
    paid: r2(paid),
    paidBack: r2(paidBack),
    netCost: r2(paid - paidBack),
    rows: rows
      .map(({ id, date, name, account, amountEur, kind }) => ({ id, date, name, account, amountEur, kind }))
      .sort((a, b) => a.date.localeCompare(b.date)),
  };
}

export interface GroupInput {
  name?: string;
  date?: string | null;
  notes?: string;
}

export const toGroup = (g: { id: string; name: string; data: Record<string, any> }): Group => ({ id: g.id, name: g.name, date: g.data.date ?? null, notes: g.data.notes ?? "" });

const group = defineEntity<Group, GroupInput>({
  entity: "group",
  type: "event",
  kind: "group",
  toRow: toGroup,
  fields: { name: f.name(200), date: f.day("date"), notes: f.text("notes") },
});
export const validateGroup = group.validate;
export const createGroup = group.create;
export const updateGroup = group.update;
export const listGroupThings = group.list;
