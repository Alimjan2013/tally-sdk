/** Receipts, invoices and bookings: saved, linked to a bank row, removed, restored. */
import { addDays, r2 } from "../util";
import { defaultShare, fxRate, GUESSED_DAYS_BEFORE, itemsSum, parseSharedBy, scaleTo, shareFor, type RemoveResult, type RowReceipt, type SaveRequest, type WaitingReceipt } from "../receipts";
import { rowNameFor } from "../row-name";
import type { Document, Maker } from "../project";
import type { Txn } from "../report";
import { accountsFrom } from "../know";
import type { Db, Statement } from "./client";
import { judge, load, write, type Loaded } from "./core";
import { docWindow, pickRow, scoreRows, type DocKind, type MatchDoc, type ScoredRow } from "../engine/receipt-match";
import type { rowStore } from "./store-rows";
import { setRow } from "./row-change";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const docItems = (d: Document) => d.items.filter((i) => !i.removed);
const live = (d: Document) => !d.removed;

export function receiptStore(db: Db, f: typeof fetch | undefined, { getTxn, listTxns }: Pick<ReturnType<typeof rowStore>, "getTxn" | "listTxns">) {
  const docsOn = (l: Loaded, rowId: string) => l.documents.filter((d) => live(d) && d.txnId === rowId);

  async function linkedItemIds(ledgerRow: string): Promise<string[]> {
    if (!UUID.test(ledgerRow)) return [];
    return docsOn(await load(db), ledgerRow).flatMap((d) => docItems(d).map((i) => i.id));
  }

  /** Rename a bank row, keeping the bank's text. A row renamed by hand keeps its name unless `force`. */
  function renameFields(t: Txn, name: string, force: boolean): Record<string, unknown> {
    name = name.trim().slice(0, 200);
    if (!name || t.name === name || (!force && t.bankName != null)) return {};
    return { name };
  }

  const withNote = (t: Txn, note: string) => (t.notes.includes(note) ? {} : { notes: t.notes ? `${t.notes} · ${note}` : note });

  async function sameReceiptSaved(date: string, total: number, dateGuessed = false): Promise<number> {
    const docs = (await load(db)).documents.filter((d) => live(d) && d.total === total && (dateGuessed ? d.date >= addDays(date, -GUESSED_DAYS_BEFORE) : d.date === date));
    return docs.length;
  }

  /** A new document fact, its lines with fresh ids. */
  function docStatement(id: string, req: SaveRequest, items: { item: string; price: number; discount?: boolean; subCategory?: string }[], extra: { currency?: string; total: number; guessed: boolean }): Statement {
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
    return {
      text: "insert into facts (id, type, source, external_id, date, amount, currency, data) values ($1, 'document', $2, $3, $4, $5, $6, $7::jsonb)",
      params: [id, req.source ?? "web", id, req.date, extra.total, extra.currency ?? "EUR", JSON.stringify(data)],
    };
  }

  async function saveReceipt(req: SaveRequest) {
    const l = await load(db);
    const stmts: Statement[] = [];
    const removedIds: string[] = [];
    const row = req.ledgerRow ? l.rows.find((r) => r.id === req.ledgerRow) : undefined;
    if (req.ledgerRow) {
      const existing = docsOn(l, req.ledgerRow);
      const lines = existing.flatMap(docItems).length;
      if (lines && !req.replace) return { conflict: lines } as const;
      for (const d of existing) stmts.push(judge({ id: d.id, field: "ignore", value: true, by: "you" }));
      removedIds.push(...existing.map((d) => d.id));
    }
    const errors: string[] = [];
    const currency = req.currency && req.currency !== "EUR" ? req.currency : undefined;
    let items = req.items;
    if (currency) {
      const eur = req.ledgerRow && req.eurTotal ? req.eurTotal : null;
      const rate = eur ? null : await fxRate(currency, req.date, f);
      if (eur) items = scaleTo(items, eur);
      else if (rate) items = scaleTo(items, r2(itemsSum(items) * rate));
      else errors.push(`no ${currency} rate for ${req.date}: prices saved in ${currency}`);
    }
    const total = req.total ?? itemsSum(req.items);
    const receiptId = crypto.randomUUID();
    stmts.push(docStatement(receiptId, req, items, { currency, total, guessed: !req.ledgerRow && !!req.dateGuessed }));
    let share: number | undefined;
    let renamed: string | undefined;
    if (req.ledgerRow && items.length) {
      stmts.push(judge({ id: receiptId, field: "entry", value: req.ledgerRow, by: "you" }));
      if (row) {
        const next: Record<string, unknown> = {};
        if (req.note) Object.assign(next, withNote(row, req.note));
        if (req.sharedBy && req.sharedBy > 1) next.share = share = shareFor(req.sharedBy);
        if (req.rowName) {
          const ren = renameFields(row, req.rowName, !!req.renameForce);
          if (ren.name) (next.name = ren.name), (renamed = req.rowName);
        }
        stmts.push(...setRow(l, row, next, "you"));
      }
    }
    await write(db, stmts);
    return { created: items.length, removed: removedIds.length, errors, pageTable: false, share, renamed, receiptId, removedIds };
  }

  async function rowReceipt(ledgerRow: string): Promise<RowReceipt> {
    const docs = UUID.test(ledgerRow) ? docsOn(await load(db), ledgerRow) : [];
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
    if (sharedBy <= 1) return { next: {} };
    if (restoring) return { share: shareFor(sharedBy), next: { share: shareFor(sharedBy) } };
    const left = Math.max(1, ...docsOn(l, rowId).filter((d) => !without.has(d.id)).map((d) => parseSharedBy(d.sharedBy as any) ?? 1));
    if (left > 1) return { next: {} };
    const row = l.rows.find((r) => r.id === rowId);
    // Only undo our own 1/N: a Share typed by hand stays.
    if (!row || Math.abs(row.share - shareFor(sharedBy)) >= 0.0001) return { next: {} };
    const share = defaultShare(row.account, accountsFrom(l.things));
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
    await write(db, stmts);
    return share;
  }

  async function removeReceipt(by: { ledgerRow?: string; receiptId?: string }): Promise<RemoveResult> {
    if (by.ledgerRow && !UUID.test(by.ledgerRow)) return { removed: 0, pageIds: [], ledgerRow: by.ledgerRow };
    const l = await load(db);
    const docs = l.documents.filter((d) => live(d) && (by.ledgerRow ? d.txnId === by.ledgerRow : d.receiptId === by.receiptId));
    if (!docs.length) return { removed: 0, pageIds: [], ledgerRow: by.ledgerRow ?? null };
    const rows = by.ledgerRow ? [by.ledgerRow] : paymentsOf(docs);
    const share = await setIgnored(l, docs, rows, true);
    return { removed: docs.flatMap(docItems).length, pageIds: docs.map((d) => d.id), ledgerRow: rows[0] ?? null, share };
  }

  async function restoreReceipt(ids: string[]) {
    const l = await load(db);
    const docs = l.documents.filter((d) => d.removed && ids.includes(d.id));
    const rows = paymentsOf(docs);
    const share = await setIgnored(l, docs, rows, false);
    return { restored: docs.flatMap(docItems).length, ledgerRow: rows[0] ?? null, share };
  }

  async function waitingReceipts(): Promise<(WaitingReceipt & { doc: Document })[]> {
    return (await load(db)).documents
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

  /** What the matcher needs to know about a waiting document. */
  async function docFor(r: WaitingReceipt): Promise<MatchDoc> {
    return {
      date: r.date,
      total: Math.abs(r.total),
      incoming: r.total < 0,
      currency: r.currency,
      rate: r.currency && r.currency !== "EUR" ? await fxRate(r.currency, r.date, f) : 1,
      store: r.store,
      kind: (r.docKind as DocKind | undefined) ?? null,
      ref: r.docRef ?? null,
      dueDate: r.dueDate ?? null,
      dateGuessed: r.dateGuessed,
    };
  }

  /** Puts a waiting document on a bank row: its prices in euros, note, 1/N share and a clearer name; one decision (undo takes it all back). */
  function linkStatements(l: Loaded, r: WaitingReceipt & { doc: Document }, row: Txn, d: { step: Maker; confidence: number | null; reason: string }): Statement[] {
    const batch = crypto.randomUUID();
    const items = r.currency ? scaleTo(r.items, Math.abs(row.amountEur ?? 0)) : r.items;
    const prices = new Map(r.items.map((i, n) => [(i as any).id as string, items[n].price]));
    const data = { ...r.doc, items: r.doc.items.map((i) => ({ ...i, price: prices.get(i.id) ?? i.price })) };
    const stmts: Statement[] = [
      {
        text: "update facts set data = jsonb_set(data, '{items}', $2::jsonb) - 'dateGuessed', date = case when (data ->> 'dateGuessed')::boolean then $3::date else date end, updated_at = now() where id = $1",
        params: [r.doc.id, JSON.stringify(data.items.map(({ id, item, price, discount, subCategory }, line) => ({ id, line, item, price, discount, subCategory }))), row.date],
      },
      judge({ id: r.doc.id, field: "entry", value: row.id, by: d.step, batch, confidence: d.confidence, reason: d.reason }),
    ];
    const next: Record<string, unknown> = {};
    if (r.note) Object.assign(next, withNote(row, r.note));
    if (r.sharedBy && r.sharedBy > 1) next.share = shareFor(r.sharedBy);
    const name = rowNameFor({ store: r.store, summary: r.note, kind: r.docKind });
    if (name) Object.assign(next, renameFields(row, name, false));
    stmts.push(...setRow(l, row, next, d.step, { batch, confidence: d.confidence, reason: d.reason }));
    return stmts;
  }

  /**
   * Finds the bank row for each waiting receipt, invoice or booking by score (reference,
   * merchant, amount, date). Links the best one when it is clearly ahead; the others keep
   * waiting with their top suggestions.
   */
  async function linkWaitingReceipts(dryRun = false) {
    const waiting = await waitingReceipts();
    const linked: string[] = [];
    const stillWaiting: string[] = [];
    const waitingIds: string[] = [];
    const suggestions: Record<string, ScoredRow[]> = {};
    const taken = new Set<string>();
    for (const r of waiting) {
      const label = `${r.date} ${r.store ?? "receipt"} ${Math.abs(r.total).toFixed(2)}`;
      const doc = await docFor(r);
      const { from, to } = docWindow(doc);
      const scored = scoreRows(await listTxns(from, to), doc, taken);
      const pick = pickRow(scored);
      if (!pick) {
        stillWaiting.push(`${label}: ${scored.length ? `${scored.length} ${scored.length === 1 ? "payment could fit" : "payments could fit"}` : "no payment yet"}`);
        waitingIds.push(r.receiptId);
        suggestions[r.receiptId] = scored.slice(0, 3);
        continue;
      }
      taken.add(pick.row.id);
      linked.push(`${label} -> ${pick.row.date} ${pick.row.name} ${pick.row.amountEur} (${pick.row.why.join(", ")})${r.sharedBy && r.sharedBy > 1 ? ` (shared by ${r.sharedBy})` : ""}`);
      if (dryRun) continue;
      const l = await load(db);
      const row = l.rows.find((x) => x.id === pick.row.id)!;
      await write(db, linkStatements(l, r, row, { step: "receipt", confidence: pick.confidence, reason: pick.row.why.join(", ") }));
    }
    return { waiting: waiting.length, linked, stillWaiting, waitingIds, suggestions };
  }

  /** Waiting documents with their best payment suggestions (for the Inbox). */
  async function waitingWithSuggestions() {
    const out: { receipt: WaitingReceipt; suggestions: ScoredRow[] }[] = [];
    for (const { doc: _doc, ...r } of await waitingReceipts()) {
      const d = await docFor(r);
      const { from, to } = docWindow(d);
      out.push({ receipt: r, suggestions: scoreRows(await listTxns(from, to), d).slice(0, 3) });
    }
    return out;
  }

  /** You picked the payment for a waiting document. */
  async function linkReceipt(receiptId: string, txnId: string) {
    const r = (await waitingReceipts()).find((w) => w.receiptId === receiptId);
    if (!r) throw new Error("That document is not waiting for a payment any more.");
    const l = await load(db);
    const t = UUID.test(txnId) ? l.rows.find((x) => x.id === txnId) : undefined;
    if (!t || t.amountEur == null) throw new Error("No such payment.");
    if (t.receiptItems) throw new Error("That payment already has a document.");
    await write(db, linkStatements(l, r, t, { step: "you", confidence: null, reason: "You picked this payment" }));
    return (await getTxn(t.id))!;
  }

  return { linkedItemIds, rowReceipt, sameReceiptSaved, saveReceipt, removeReceipt, restoreReceipt, linkWaitingReceipts, waitingWithSuggestions, linkReceipt };
}
