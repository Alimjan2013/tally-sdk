/**
 * Everything tally shows is computed from three lists (migration 0009):
 *   facts      what the outside world told us: bank lines, documents, balance readings;
 *   judgments  decisions about a subject (a fact, a merchant, a person), with who made them;
 *   things     named things: accounts, people, events, categories, merchants.
 * `project` turns them into the rows, debts, balances and documents the rest of tally already works with,
 * so reports, net worth and the screens don't change. It is pure: the Worker and the browser can both run it.
 *
 * Which judgment decides: the newest one that is neither proposed (an Inbox suggestion) nor undone. That is
 * "the last write wins", the same as the old columns; who beats whom comes later as its own change.
 */
import type { Snapshot } from "./balances";
import type { Debt, DebtKind } from "./debts";
import type { Person } from "./people";
import type { Txn } from "./report";
import type { Kind } from "./types";

export interface Fact {
  id: string;
  type: "bank" | "document" | "balance";
  source: string;
  externalId: string | null;
  account: string | null;
  date: string;
  amount: number | null;
  currency: string;
  data: Record<string, any>;
  created: string;
}

export type SubjectType = "fact" | "merchant" | "person" | "thing";
/** Who made a judgment: you, or the step that decided (import, your rule, transfer matching, ...). */
export type Maker = "you" | "legacy" | "import" | "rule" | "transfer" | "history" | "model" | "receipt" | "settle" | "pairing" | "account" | "group";

export interface Judgment {
  id: string;
  subjectType: SubjectType;
  subjectId: string;
  field: string;
  value: any;
  by: Maker;
  confidence: number | null;
  reason: string;
  proposed: boolean;
  created: string;
  undone: string | null;
  /** The decision it was part of: judgments one step made at once (undone together). */
  batch?: string | null;
}

export interface Thing {
  id: string;
  type: "account" | "person" | "event" | "category" | "merchant" | "rule" | "setting";
  key: string | null;
  name: string;
  data: Record<string, any>;
  archived: boolean;
}

export interface Core {
  facts: Fact[];
  judgments: Judgment[];
  things: Thing[];
}

export interface DocItem {
  id: string;
  item: string;
  price: number;
  discount: boolean;
  subCategory: string;
  /** Taken off the receipt (the rest of it still counts). */
  removed: boolean;
}

/** A receipt, invoice or booking, with the bank line it belongs to. */
export interface Document {
  id: string;
  receiptId: string;
  date: string;
  store: string | null;
  total: number | null;
  currency: string | null;
  sharedBy: number | null;
  docKind: string | null;
  docRef: string | null;
  dueDate: string | null;
  note: string | null;
  dateGuessed: boolean;
  fileKey: string | null;
  source: string;
  items: DocItem[];
  txnId: string | null;
  removed: boolean;
}

export interface State {
  rows: Txn[];
  documents: Document[];
  snapshots: Snapshot[];
  debts: Debt[];
  people: Person[];
}

/** What "ignore" says of a line you took back: as if it was never imported. (A line your rules ignore stays known, so it isn't asked about again.) */
export const REMOVED = "removed";

/** The import id of a line taken back and then imported again: the new fact has the real one, and shares nothing with this one. */
export const replacedId = (factId: string) => `taken-back|${factId}`;

const key = (type: string, id: string, field: string) => `${type}\u0000${id}\u0000${field}`;

/** The deciding judgment for every (subject, field). */
export function decide(judgments: Judgment[]): Map<string, Judgment> {
  const out = new Map<string, Judgment>();
  for (const j of judgments) {
    if (j.proposed || j.undone) continue;
    const k = key(j.subjectType, j.subjectId, j.field);
    const cur = out.get(k);
    // Ties (same millisecond) go to the later one in the list: loadCore lists them in time order.
    if (!cur || j.created >= cur.created) out.set(k, j);
  }
  return out;
}

/** The deciding judgment for a (subject, field), or undefined. */
export type Current = (type: SubjectType, id: string, field: string) => Judgment | undefined;

export function currentOf(judgments: Judgment[]): Current {
  const decided = decide(judgments);
  return (t, id, f) => decided.get(key(t, id, f));
}

export function project({ facts, judgments, things }: Core): State {
  const decided = decide(judgments);
  const val = (id: string, field: string) => decided.get(key("fact", id, field))?.value ?? null;
  const thingById = new Map(things.map((t) => [t.id, t]));

  const documents: Document[] = facts
    .filter((f) => f.type === "document")
    .map((f) => ({
      id: f.id,
      receiptId: f.externalId ?? f.id,
      date: f.date,
      store: f.data.store ?? null,
      total: f.data.total ?? null,
      currency: f.data.currency ?? null,
      sharedBy: f.data.sharedBy ?? null,
      docKind: f.data.docKind ?? null,
      docRef: f.data.docRef ?? null,
      dueDate: f.data.dueDate ?? null,
      note: f.data.note ?? null,
      dateGuessed: !!f.data.dateGuessed,
      fileKey: f.data.fileKey ?? null,
      source: f.source,
      items: (f.data.items ?? []).map((i: any) => ({ id: i.id, item: i.item, price: Number(i.price), discount: !!i.discount, subCategory: i.subCategory, removed: !!i.removed })),
      txnId: val(f.id, "entry"),
      removed: !!val(f.id, "ignore"),
    }));

  const itemsOn = new Map<string, number>();
  for (const d of documents) if (d.txnId && !d.removed) itemsOn.set(d.txnId, (itemsOn.get(d.txnId) ?? 0) + d.items.filter((i) => !i.removed).length);

  // Newest first, like the ledger always listed them (sums run in this order, so cents round the same way).
  // A line your rules say is not yours ("ignore") is not a row at all.
  // Nor is a line of an account that doesn't count yet, or not on that day (AccountDef.countsFrom).
  const countsFrom = new Map(things.filter((t) => t.type === "account" && t.data.counts_from !== undefined).map((t) => [t.name, t.data.counts_from as string | null]));
  const counts = (f: Fact) => {
    const from = countsFrom.get(f.account ?? "");
    return from === undefined || (from !== null && f.date >= from);
  };
  const bank = facts.filter((f) => f.type === "bank" && counts(f) && !val(f.id, "ignore")).sort((a, b) => b.date.localeCompare(a.date) || b.created.localeCompare(a.created));
  const pairedTo = new Set(bank.map((f) => val(f.id, "transfer")).filter(Boolean));

  const rows: Txn[] = bank.map((f) => {
    const renamed = val(f.id, "name");
    // -1: money the bank shows coming in is, for you, money out (your rule said so).
    const sign = val(f.id, "sign") === -1 ? -1 : 1;
    const about = val(f.id, "about");
    const events: string[] = val(f.id, "events") ?? [];
    const eventOf = (kind: string) => events.find((id) => thingById.get(id)?.data.kind === kind) ?? null;
    return {
      id: f.id,
      date: f.date,
      name: renamed ?? f.data.bankText ?? "",
      ...(renamed != null ? { bankName: f.data.bankText } : {}),
      account: f.account as Txn["account"],
      // A line in another currency has no EUR amount from the bank; its EUR value is a judgment (core/fx.ts).
      amountHome: (f.amount ?? val(f.id, "eur")) == null ? null : (f.amount ?? val(f.id, "eur")) * sign,
      kind: val(f.id, "kind") as Kind | null,
      category: val(f.id, "category"),
      to: val(f.id, "to") ?? null,
      share: val(f.id, "share") ?? 1,
      // A bank line nobody has decided yet is a question too.
      needsReview: !!val(f.id, "review") || (!!f.account && val(f.id, "kind") == null),
      notes: val(f.id, "notes") ?? "",
      group: eventOf("group"),
      trip: eventOf("trip"),
      origAmount: f.data.origAmount == null ? null : f.data.origAmount * sign,
      origCurrency: f.data.origCurrency ?? null,
      receiptItems: itemsOn.get(f.id) ?? 0,
      matched: val(f.id, "transfer") != null || pairedTo.has(f.id),
      ...(about ? { about } : {}),
    };
  });

  const snapshots: Snapshot[] = facts
    .filter((f) => f.type === "balance" && !val(f.id, "ignore"))
    .map((f) => ({
      id: f.id,
      account: f.account as Snapshot["account"],
      date: f.date,
      balance: f.amount ?? 0,
      currency: f.currency,
      source: f.source as Snapshot["source"],
      expected: f.data.expected ?? null,
      gap: f.data.gap ?? null,
      note: f.data.note ?? "",
      created: f.created,
    }));

  const rowById = new Map(rows.map((r) => [r.id, r]));
  const debts: Debt[] = judgments
    .filter((j) => j.subjectType === "person" && j.field === "debt" && !j.undone && !j.proposed)
    .map((j) => {
      const v = j.value;
      const row = v.txn ? rowById.get(v.txn) : undefined;
      return {
        id: v.id ?? j.id,
        personId: j.subjectId,
        txnId: v.txn ?? null,
        kind: v.kind as DebtKind,
        amount: Number(v.amount),
        weight: v.weight == null ? null : Number(v.weight),
        source: j.by === "you" ? "you" : "auto",
        note: v.note ?? "",
        date: row?.date ?? j.created.slice(0, 10),
        name: row?.name || v.note || "",
        rowAmount: row?.amountHome ?? null,
      };
    });

  const people: Person[] = things
    .filter((t) => t.type === "person")
    .map((t) => ({ id: t.id, name: t.name, relation: t.data.relation, aliases: t.data.aliases ?? [], notes: t.data.notes ?? "", archived: t.archived }));

  return { rows, documents, snapshots, debts, people };
}
