/**
 * The receipts step: each waiting receipt, invoice or booking finds its bank row by score (reference, merchant,
 * amount, date) and is linked when one row is clearly ahead; the others keep waiting with their top suggestions.
 * A link is one decision: the document's prices in euros, its note, a 1/N share and a clearer row name.
 */
import { entriesOn } from "../debts";
import { homeCurrency } from "../currency";
import type { WaitingReceipt } from "../receipts";
import { rowNameFor } from "../row-name";
import type { Document, Maker } from "../project";
import type { Txn } from "../report";
import type { Change } from "../store";
import { judge, type Loaded } from "../view";
import { setRow } from "../row-change";
import { docWindow, pickRow, scoreRows, type DocKind, type MatchDoc, type ScoredRow } from "../engine/receipt-match";
import type { StepContext } from "./context";

const round2 = (n: number) => Math.round(n * 100) / 100;

export const itemsSum = (items: { price: number }[]) => round2(items.reduce((s, i) => s + i.price, 0));

/** Units of your home currency per 1 unit of `currency` on `date` (ECB rates via frankfurter.app), or null if unknown. */
export async function fxRate(currency: string, home: string, date: string, f: typeof fetch = fetch): Promise<number | null> {
  if (!currency || currency === home) return 1;
  if (!/^[A-Z]{3}$/.test(currency)) return null;
  try {
    const res = await f(`https://api.frankfurter.app/${date}?from=${currency}&to=${home}`);
    if (!res.ok) return null;
    const data: any = await res.json();
    return typeof data?.rates?.[home] === "number" ? data.rates[home] : null;
  } catch {
    return null;
  }
}

/** Scale prices so they add up to `eurTotal` exactly (rounding left on the largest line). */
export function scaleTo<T extends { price: number }>(items: T[], eurTotal: number): T[] {
  const sum = items.reduce((s, i) => s + i.price, 0);
  if (!items.length || !sum) return items;
  eurTotal = Math.sign(sum) * Math.abs(eurTotal); // money in stays negative
  const out = items.map((i) => ({ ...i, price: round2((i.price * eurTotal) / sum) }));
  const diff = round2(eurTotal - itemsSum(out));
  if (diff) {
    const big = out.reduce((b, i, n) => (Math.abs(i.price) > Math.abs(out[b].price) ? n : b), 0);
    out[big] = { ...out[big], price: round2(out[big].price + diff) };
  }
  return out;
}

/** Days a payment may be before an undated document (bookings, emails without a date). */
export const GUESSED_DAYS_BEFORE = 30;

/** Parse a "shared by" count: a whole number 1..20 (number or numeric string), else undefined. */
export function parseSharedBy(v: unknown): number | undefined {
  const n = typeof v === "string" && v.trim() ? Number(v.trim().replace(",", ".")) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) return undefined;
  const k = Math.round(n);
  return k >= 1 && k <= 20 ? k : undefined;
}

/** Your share of a payment split N ways. */
export const shareFor = (sharedBy: number) => Math.round((1 / sharedBy) * 10000) / 10000;

export const docItems = (d: Document) => d.items.filter((i) => !i.removed);
export const live = (d: Document) => !d.removed;

/** Rename a bank row, keeping the bank's text. A row renamed by hand keeps its name unless `force`. */
export function renameFields(t: Txn, name: string, force: boolean): Record<string, unknown> {
  name = name.trim().slice(0, 200);
  if (!name || t.name === name || (!force && t.bankName != null)) return {};
  return { name };
}

export const withNote = (t: Txn, note: string) => (t.notes.includes(note) ? {} : { notes: t.notes ? `${t.notes} · ${note}` : note });

export type Waiting = WaitingReceipt & { doc: Document };

/** Documents not on a bank row yet. */
export function waitingOf(l: Loaded): Waiting[] {
  return l.documents
    .filter((d) => live(d) && !d.txnId)
    .map((d) => {
      const items = docItems(d).map((i) => ({ id: i.id, item: i.item, price: i.price, discount: i.discount, subCategory: i.subCategory }));
      const total = d.total ?? (d.currency ? NaN : itemsSum(items));
      return {
        doc: d,
        receiptId: d.receiptId,
        date: d.date,
        store: d.store || undefined,
        total,
        sharedBy: parseSharedBy(d.sharedBy as any),
        currency: d.currency || undefined,
        note: d.note || undefined,
        dateGuessed: d.dateGuessed,
        docKind: d.docKind || undefined,
        docRef: d.docRef || undefined,
        dueDate: d.dueDate || undefined,
        pageIds: [d.id],
        items,
      };
    })
    .filter((w) => w.date && Number.isFinite(w.total));
}

/** What the matcher needs to know about a waiting document (a foreign one needs that day's rate). */
export async function docFor(r: WaitingReceipt, home: string, f?: typeof fetch): Promise<MatchDoc> {
  return {
    date: r.date,
    total: Math.abs(r.total),
    incoming: r.total < 0,
    currency: r.currency,
    home,
    rate: r.currency && r.currency !== home ? await fxRate(r.currency, home, r.date, f) : 1,
    store: r.store,
    kind: (r.docKind as DocKind | undefined) ?? null,
    ref: r.docRef ?? null,
    dueDate: r.dueDate ?? null,
    dateGuessed: r.dateGuessed,
  };
}

/** Rows a document could be paid by, best first. */
export async function suggestionsFor(l: Loaded, r: WaitingReceipt, f?: typeof fetch, taken?: Set<string>): Promise<ScoredRow[]> {
  const doc = await docFor(r, homeCurrency(l.things), f);
  const { from, to } = docWindow(doc);
  return scoreRows(l.rows.filter((t) => t.date >= from && t.date <= to), doc, taken);
}

/** Puts a waiting document on a bank row: one decision (undo takes it all back). */
export function linkChanges(l: Loaded, r: Waiting, row: Txn, d: { step: Maker; confidence: number | null; reason: string; batch: string }): Change[] {
  const { batch, confidence, reason } = d;
  const items = r.currency ? scaleTo(r.items, Math.abs(row.amountHome ?? 0)) : r.items;
  const prices = new Map(r.items.map((i, n) => [(i as any).id as string, items[n].price]));
  const fact = l.core.facts.find((x) => x.id === r.doc.id)!;
  const { dateGuessed, ...data } = fact.data;
  data.items = r.doc.items.map(({ id, item, price, discount, subCategory }, line) => ({ id, line, item, price: prices.get(id) ?? price, discount, subCategory }));
  const next: Record<string, unknown> = {};
  if (r.note) Object.assign(next, withNote(row, r.note));
  // A payment split with people keeps that split: its share and what they owe go together.
  if (r.sharedBy && r.sharedBy > 1 && !entriesOn(l, row.id).length) next.share = shareFor(r.sharedBy);
  const name = rowNameFor({ store: r.store, summary: r.note, kind: r.docKind });
  if (name) Object.assign(next, renameFields(row, name, false));
  return [
    { op: "setFact", id: fact.id, set: { data, ...(dateGuessed ? { date: row.date } : {}) } },
    judge({ id: r.doc.id, field: "entry", value: row.id, by: d.step, batch, confidence, reason }),
    ...setRow(l, row, next, d.step, { batch, confidence, reason }),
  ];
}

export async function receiptsStep(l: Loaded, ctx: Pick<StepContext, "id"> & { fetch?: typeof fetch }) {
  const waiting = waitingOf(l);
  const linked: string[] = [];
  const stillWaiting: string[] = [];
  const waitingIds: string[] = [];
  const suggestions: Record<string, ScoredRow[]> = {};
  const taken = new Set<string>();
  const changes: Change[][] = [];
  for (const r of waiting) {
    const label = `${r.date} ${r.store ?? "receipt"} ${Math.abs(r.total).toFixed(2)}`;
    const scored = await suggestionsFor(l, r, ctx.fetch, taken);
    const pick = pickRow(scored);
    if (!pick) {
      stillWaiting.push(`${label}: ${scored.length ? `${scored.length} ${scored.length === 1 ? "payment could fit" : "payments could fit"}` : "no payment yet"}`);
      waitingIds.push(r.receiptId);
      suggestions[r.receiptId] = scored.slice(0, 3);
      continue;
    }
    taken.add(pick.row.id);
    linked.push(`${label} -> ${pick.row.date} ${pick.row.name} ${pick.row.amountHome} (${pick.row.why.join(", ")})${r.sharedBy && r.sharedBy > 1 ? ` (shared by ${r.sharedBy})` : ""}`);
    const row = l.rows.find((x) => x.id === pick.row.id)!;
    changes.push(linkChanges(l, r, row, { step: "receipt", confidence: pick.confidence, reason: pick.row.why.join(", "), batch: ctx.id() }));
  }
  return { summary: { waiting: waiting.length, linked, stillWaiting, waitingIds, suggestions }, changes };
}
