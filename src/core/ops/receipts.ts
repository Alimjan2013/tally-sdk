/** Receipts, invoices and bookings: saved, linked to a bank row, removed, restored. */
import { entriesOn } from "../debts";
import { homeCurrency } from "../currency";
import { UUID, addDays, isDay, r2 } from "../util";
import { shareOf } from "../accounts";
import { type RemoveResult, type RowReceipt, type SavedReceipt, type SaveRequest, type WaitingReceipt } from "../receipts";
import { fxRate, GUESSED_DAYS_BEFORE, itemsSum, parseSharedBy, scaleTo, shareFor } from "../steps/receipts";
import type { Document } from "../project";
import { accountsFrom } from "../know";
import type { Change } from "../store";
import type { Ledger, Loaded } from "../view";
import { judge } from "../view";
import { otherMerchant, type ScoredRow } from "../engine/receipt-match";
import { docItems, linkChanges, live, renameFields, suggestionsFor, waitingOf, withNote } from "../steps/receipts";
import type { rowOps } from "./rows";
import { setRow } from "../row-change";
import { restsOnDocument, undoOf } from "../undo";

export function receiptOps(io: Ledger, f: typeof fetch | undefined, { getTxn }: Pick<ReturnType<typeof rowOps>, "getTxn">) {
  const docsOn = (l: Loaded, rowId: string) => l.documents.filter((d) => live(d) && d.txnId === rowId);

  async function linkedItemIds(ledgerRow: string): Promise<string[]> {
    if (!UUID.test(ledgerRow)) return [];
    return docsOn(await io.load(), ledgerRow).flatMap((d) => docItems(d).map((i) => i.id));
  }

  /**
   * Receipts already saved with this total on this day: the same paper sent twice, or two purchases that look alike.
   * With a shop, one clearly from another shop is left out. Without a date on the receipt, those of the last weeks count.
   */
  async function savedAlike(date: string, total: number, { dateGuessed = false, store }: { dateGuessed?: boolean; store?: string } = {}): Promise<SavedReceipt[]> {
    const l = await io.load();
    return l.documents
      .filter((d) => live(d) && d.total === total && (dateGuessed ? d.date >= addDays(date, -GUESSED_DAYS_BEFORE) : d.date === date) && !otherMerchant(store, d.store))
      .map((d) => ({ receiptId: d.id, date: d.date, store: d.store || undefined, ledgerRow: (d.txnId && l.rows.find((r) => r.id === d.txnId)?.id) || null }));
  }

  const sameReceiptSaved = async (date: string, total: number, dateGuessed = false): Promise<number> => (await savedAlike(date, total, { dateGuessed })).length;

  /** A new document fact, its lines with fresh ids. */
  function docFact(id: string, req: SaveRequest, items: { item: string; price: number; discount?: boolean; subCategory?: string }[], extra: { currency?: string; home: string; total: number; guessed: boolean }): Change {
    const data = Object.fromEntries(
      Object.entries({
        store: req.store ?? null,
        total: extra.total,
        currency: extra.currency ?? null,
        docKind: req.docKind ?? null,
        docRef: req.docRef ?? null,
        dueDate: req.dueDate ?? null,
        sharedBy: req.sharedBy ?? null,
        note: req.note ?? null,
        dateGuessed: extra.guessed || null,
        fileKey: req.fileKey ?? null,
        items: items.map((i, line) => ({ id: crypto.randomUUID(), line, item: i.item || "(item)", price: i.price, discount: !!i.discount, subCategory: i.subCategory || "Other" })),
      }).filter(([, v]) => v !== null),
    );
    return { op: "addFact", fact: { id, type: "document", source: req.source ?? "web", externalId: id, date: req.date, amount: extra.total, currency: extra.currency ?? extra.home, data } };
  }

  async function saveReceipt(req: SaveRequest) {
    if (!isDay(req.date)) throw new Error(`date "${req.date}" is not a YYYY-MM-DD date`);
    if (req.dueDate != null && !isDay(req.dueDate)) throw new Error(`dueDate "${req.dueDate}" is not a YYYY-MM-DD date`);
    const bad = req.items.find((i) => !Number.isFinite(i.price));
    if (bad) throw new Error(`The price of "${bad.item}" is not a number.`);
    if (req.total != null && !Number.isFinite(req.total)) throw new Error("total is not a number");
    const l = await io.load();
    const stmts: Change[] = [];
    const removedIds: string[] = [];
    const row = req.ledgerRow ? l.rows.find((r) => r.id === req.ledgerRow) : undefined;
    if (req.ledgerRow) {
      // On a payment that isn't there it would be on no payment and not in the waiting list either.
      if (!row) throw new Error("No such payment.");
      const existing = docsOn(l, req.ledgerRow);
      const lines = existing.flatMap(docItems).length;
      if (lines && !req.replace) return { conflict: lines } as const;
      for (const d of existing) stmts.push(judge({ id: d.id, field: "ignore", value: true, by: "you" }));
      removedIds.push(...existing.map((d) => d.id));
    }
    const errors: string[] = [];
    const home = homeCurrency(l.things);
    const currency = req.currency && req.currency !== home ? req.currency : undefined;
    let items = req.items;
    if (currency) {
      const eur = req.ledgerRow && req.eurTotal ? req.eurTotal : null;
      const rate = eur ? null : await fxRate(currency, home, req.date, f);
      if (eur) items = scaleTo(items, eur);
      else if (rate) items = scaleTo(items, r2(itemsSum(items) * rate));
      else errors.push(`no ${currency} rate for ${req.date}: prices saved in ${currency}`);
    }
    const total = req.total ?? itemsSum(req.items);
    const receiptId = crypto.randomUUID();
    stmts.push(docFact(receiptId, req, items, { currency, home, total, guessed: !req.ledgerRow && !!req.dateGuessed }));
    let share: number | undefined;
    let renamed: string | undefined;
    if (req.ledgerRow && items.length) {
      stmts.push(judge({ id: receiptId, field: "entry", value: req.ledgerRow, by: "you" }));
      if (row) {
        const next: Record<string, unknown> = {};
        if (req.note) Object.assign(next, withNote(row, req.note));
        if (req.sharedBy && req.sharedBy > 1 && !entriesOn(l, row.id).length) next.share = share = shareFor(req.sharedBy);
        if (req.rowName) {
          const ren = renameFields(row, req.rowName, !!req.renameForce);
          if (ren.name) (next.name = ren.name), (renamed = req.rowName);
        }
        stmts.push(...setRow(l, row, next, "you"));
      }
    }
    await io.write(stmts);
    return { created: items.length, removed: removedIds.length, errors, share, renamed, receiptId, removedIds };
  }

  const rowReceipt = async (ledgerRow: string): Promise<RowReceipt> => receiptOf(UUID.test(ledgerRow) ? docsOn(await io.load(), ledgerRow) : []);

  /** One saved receipt by its own id, also while it waits for its payment. Null when there is none (or it was removed). */
  async function savedReceipt(receiptId: string): Promise<RowReceipt | null> {
    const docs = (await io.load()).documents.filter((d) => live(d) && d.receiptId === receiptId);
    if (!docs.length) return null;
    const r = receiptOf(docs);
    // A bill read without lines still says what it comes to.
    return { ...r, total: docs[0]!.total ?? r.total };
  }

  function receiptOf(docs: Document[]): RowReceipt {
    const out: RowReceipt = { total: 0, items: docs.flatMap((d) => docItems(d).map((i) => ({ id: i.id, item: i.item, price: i.price, discount: i.discount, subCategory: i.subCategory }))) };
    for (const d of docs) {
      out.store ??= d.store || undefined;
      out.date ??= d.date;
      out.sharedBy ??= parseSharedBy(d.sharedBy as any);
      out.currency ??= d.currency || undefined;
    }
    out.total = itemsSum(out.items);
    const keys = [...new Set(docs.map((d) => d.fileKey).filter((k): k is string => !!k))];
    if (keys.length) out.fileKeys = keys.sort();
    return out;
  }

  /** After documents left or came back: put the payment's Share back when our own 1/N no longer applies. */
  function shareAfter(l: Loaded, rowId: string, sharedBy: number, restoring: boolean, without: Set<string>): { share?: number; next: Record<string, unknown> } {
    if (sharedBy <= 1 || entriesOn(l, rowId).length) return { next: {} };
    if (restoring) return { share: shareFor(sharedBy), next: { share: shareFor(sharedBy) } };
    const left = Math.max(1, ...docsOn(l, rowId).filter((d) => !without.has(d.id)).map((d) => parseSharedBy(d.sharedBy as any) ?? 1));
    if (left > 1) return { next: {} };
    const row = l.rows.find((r) => r.id === rowId);
    // Only undo our own 1/N: a Share typed by hand stays.
    if (!row || Math.abs(row.share - shareFor(sharedBy)) >= 0.0001) return { next: {} };
    const share = shareOf(row.account, accountsFrom(l.things));
    return { share, next: { share } };
  }

  const paymentsOf = (docs: Document[]) => [...new Set(docs.map((d) => d.txnId).filter((x): x is string => !!x))];

  /** Takes documents off (or puts them back) and sets each payment's Share right for what is left. Returns the new Share, if one changed. */
  async function setIgnored(l: Loaded, docs: Document[], rows: string[], ignore: boolean): Promise<number | undefined> {
    const ids = new Set(docs.map((d) => d.id));
    const stmts = docs.map((d) => judge({ id: d.id, field: "ignore", value: ignore ? true : null, by: "you" }));
    const sharedBy = Math.max(1, ...docs.map((d) => parseSharedBy(d.sharedBy as any) ?? 1));
    let share: number | undefined;
    for (const id of rows) {
      const s = shareAfter(l, id, sharedBy, !ignore, ignore ? ids : new Set());
      const row = l.rows.find((r) => r.id === id);
      if (row) stmts.push(...setRow(l, row, s.next, "you"));
      share = s.share ?? share;
    }
    if (ignore) stmts.push(...undoOf(l, [...new Set(docs.flatMap((d) => restsOnDocument(l, d.id)))]));
    await io.write(stmts);
    return share;
  }

  async function removeReceipt(by: { ledgerRow?: string; receiptId?: string }): Promise<RemoveResult> {
    if (by.ledgerRow && !UUID.test(by.ledgerRow)) return { removed: 0, pageIds: [], ledgerRow: by.ledgerRow };
    const l = await io.load();
    const docs = l.documents.filter((d) => live(d) && (by.ledgerRow ? d.txnId === by.ledgerRow : d.receiptId === by.receiptId));
    if (!docs.length) return { removed: 0, pageIds: [], ledgerRow: by.ledgerRow ?? null };
    const rows = by.ledgerRow ? [by.ledgerRow] : paymentsOf(docs);
    const share = await setIgnored(l, docs, rows, true);
    return { removed: docs.flatMap(docItems).length, pageIds: docs.map((d) => d.id), ledgerRow: rows[0] ?? null, share };
  }

  async function restoreReceipt(ids: string[]) {
    const l = await io.load();
    const docs = l.documents.filter((d) => d.removed && ids.includes(d.id));
    const rows = paymentsOf(docs);
    const share = await setIgnored(l, docs, rows, false);
    return { restored: docs.flatMap(docItems).length, ledgerRow: rows[0] ?? null, share };
  }

  /** Waiting documents with their best payment suggestions (for the Inbox). */
  async function waitingWithSuggestions() {
    const l = await io.load();
    const out: { receipt: WaitingReceipt; suggestions: ScoredRow[] }[] = [];
    for (const { doc: _doc, ...r } of waitingOf(l)) out.push({ receipt: r, suggestions: (await suggestionsFor(l, r, f)).slice(0, 3) });
    return out;
  }

  /** You picked the payment for a waiting document. `batch` undoes it (decisions.undo). */
  async function linkReceipt(receiptId: string, txnId: string) {
    const l = await io.load();
    const r = waitingOf(l).find((w) => w.receiptId === receiptId);
    if (!r) throw new Error("That document is not waiting for a payment any more.");
    const t = UUID.test(txnId) ? l.rows.find((x) => x.id === txnId) : undefined;
    if (!t || t.amountHome == null) throw new Error("No such payment.");
    if (t.receiptItems) throw new Error("That payment already has a document.");
    const batch = crypto.randomUUID();
    await io.write(linkChanges(l, r, t, { step: "you", confidence: null, reason: "You picked this payment", batch }));
    return { row: (await getTxn(t.id))!, batch };
  }

  return { linkedItemIds, rowReceipt, savedReceipt, sameReceiptSaved, savedAlike, saveReceipt, removeReceipt, restoreReceipt, waitingWithSuggestions, linkReceipt };
}
