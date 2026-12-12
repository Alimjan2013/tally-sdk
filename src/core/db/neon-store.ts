/**
 * The tally ledger on the core model (facts, judgments, things; see core.ts). Reads project the user's core;
 * every change is a new judgment (or a new fact from outside), made by you or by the step that decided.
 */
import { addDays, r2 } from "../util";
import { accountData, rowBalanceNames, type AccountDef } from "../accounts";
import { fetchRates, makeSnapshot, oldestBase, summarize, type BalanceKey, type BalanceRow, type Snapshot, type StatementBalance } from "../balances";
import { summarizeGroup, type Group, type GroupInput, type GroupSummary } from "../groups";
import type { TxnPatch } from "../ledger";
import type { Know } from "../rule-engine";
import type { CategoryAnswer } from "../report";

/** A category's role (category thing data); a field set to false or null is taken off. */
export interface CategoryRole {
  apart?: boolean;
  everyday?: boolean;
  answer?: CategoryAnswer | null;
}
import type { BalanceSummary } from "../balances";
import { merchantRulesOf, type MerchantRule } from "../merchant-rules";
import { PAYBACK_NOTE, planMatch, type MatchCandidate } from "../match";
import {
  autoReceiptWith,
  defaultShare,
  fxRate,
  GUESSED_DAYS_BEFORE,
  itemsSum,
  parseSharedBy,
  scaleTo,
  shareFor,
  type AutoOptions,
  type AutoResult,
  type OpenAIOptions,
  type ReceiptInput,
  type ReceiptPort,
  type RemoveResult,
  type RowReceipt,
  type SaveRequest,
  type WaitingReceipt,
} from "../receipts";
import { rowNameFor } from "../row-name";
import { alreadySynced } from "../bank/sync";
import type { Document } from "../project";
import type { Txn } from "../report";
import { accountsFrom, knowFrom, ruleItems, type RuleItem } from "../know";
import { savingsAccount } from "../rule-engine";
import type { LedgerRow, RawRow } from "../types";
import type { Db, Statement } from "./client";
import { changed, decisions, judge, judgeFields, load, thingInsert, thingUpdate, thingsOf, undoBatch, write, type Loaded } from "./core";
import type { Maker } from "../project";
import { docWindow, pickRow, scoreRows, type DocKind, type MatchDoc, type ScoredRow } from "../engine/receipt-match";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A bank row's judged fields as they stand (the values a new judgment is compared with). */
export function fieldsOf(l: Loaded, t: Txn): Record<string, unknown> {
  return {
    kind: t.kind,
    category: t.category,
    to: t.to ?? null,
    share: t.share,
    review: t.needsReview ? true : null,
    notes: t.notes || null,
    name: t.bankName != null ? t.name : null,
    events: l.current("fact", t.id, "events")?.value ?? null,
    transfer: l.current("fact", t.id, "transfer")?.value ?? null,
  };
}

/** Judgments for the fields of a row that change (each a new judgment by `by`, in `batch` when given). */
export function setRow(l: Loaded, t: Txn, next: Record<string, unknown>, by: Maker, o: { batch?: string; confidence?: number | null; reason?: string } = {}): Statement[] {
  return judgeFields({ id: t.id, by, batch: o.batch ?? null, confidence: o.confidence, reason: o.reason }, changed(fieldsOf(l, t), next));
}

/** A row's events (trips, groups, any project) with the one of this kind swapped for `id` (or taken off). */
export function swapEvent(l: Pick<Loaded, "things">, events: string[], kind: "trip" | "group", id: string | null): string[] {
  const kindOf = (e: string) => l.things.find((t) => t.id === e)?.data.kind;
  return [...events.filter((e) => kindOf(e) !== kind), ...(id ? [id] : [])];
}

const docItems = (d: Document) => d.items.filter((i) => !i.removed);
const live = (d: Document) => !d.removed;

export interface NeonStoreOptions {
  fetch?: typeof fetch;
}

export type MatchSummary = ReturnType<typeof planMatch>["summary"];
export type SaveResult =
  | { conflict: number; created?: undefined; receiptId?: undefined; renamed?: undefined; share?: undefined }
  | { created: number; removed: number; errors: string[]; pageTable: boolean; share?: number; renamed?: string; receiptId: string; removedIds: string[] };
export interface LinkResult {
  waiting: number;
  linked: string[];
  stillWaiting: string[];
  /** Receipt ID of each stillWaiting entry, same order (to open or remove it). */
  waitingIds: string[];
}

/** One user's tally on Postgres: what the API, importer and pipeline call. Built by `neonStore(db)`. */
export interface NeonStore extends ReceiptPort {
  db: Db;
  /** True when `id` looks like a row id (uuid). */
  isId(id: string): boolean;

  listTxns(from: string, to: string): Promise<Txn[]>;
  categoryOptions(): Promise<string[]>;
  updateTxn(id: string, patch: TxnPatch): Promise<Txn>;
  /** Import ids of these rows that tally already has: the same id, or (for a statement) the same line from the bank sync. */
  alreadyHave(rows: RawRow[]): Promise<Set<string>>;
  /** Bank lines in as facts; the pipeline decides them. A row that carries a decision keeps it. */
  importRows(rows: (RawRow & Partial<Pick<LedgerRow, "kind" | "category" | "to" | "share" | "needsReview" | "about">>)[]): Promise<{ created: number; skipped: number; errors: string[] }>;
  matchTransfers(from: string, dryRun: boolean): Promise<MatchSummary>;

  listGroups(): Promise<GroupSummary[]>;
  createGroup(input: GroupInput): Promise<Group>;
  updateGroup(id: string, input: GroupInput): Promise<Group>;

  listAccounts(): Promise<AccountDef[]>;
  /** Adds an account or changes the one with that name. */
  saveAccount(a: AccountDef): Promise<AccountDef>;
  /** What you told tally: people, rules, accounts (see core/know.ts). */
  know(): Promise<Know>;
  /** What a category is to you: kept apart, everyday, or where one of tally's own answers files money (one category per answer). */
  saveCategory(name: string, set: CategoryRole): Promise<void>;
  listRules(): Promise<MerchantRule[]>;
  saveRule(rule: Omit<MerchantRule, "id">): Promise<MerchantRule>;
  deleteRule(id: string): Promise<void>;
  /** Every rule thing (row, unpaired, category and savings lists), in order, with what it does in words. */
  listRuleItems(): Promise<RuleItem[]>;
  /** Turns a rule on or off, or moves it one place up or down in its list. Null when there is no such rule. */
  setRuleItem(id: string, set: { on?: boolean; move?: "up" | "down" }): Promise<RuleItem | null>;

  loadBalances(today: string, f?: typeof fetch): Promise<{ snaps: Snapshot[]; rows: BalanceRow[]; summary: BalanceSummary }>;
  createSnapshot(s: Omit<Snapshot, "id" | "created">): Promise<Snapshot>;
  archiveSnapshot(id: string, archived: boolean): Promise<Snapshot | null>;
  saveStatementBalances(found: StatementBalance[], dryRun?: boolean): Promise<unknown>;

  linkedItemIds(ledgerRow: string): Promise<string[]>;
  rowReceipt(ledgerRow: string): Promise<RowReceipt>;
  saveReceipt(req: SaveRequest): Promise<SaveResult>;
  removeReceipt(by: { ledgerRow?: string; receiptId?: string }): Promise<RemoveResult>;
  restoreReceipt(ids: string[]): Promise<{ restored: number; ledgerRow: string | null; share?: number }>;
  linkWaitingReceipts(dryRun?: boolean): Promise<LinkResult>;
  autoReceipt(ai: OpenAIOptions, input: ReceiptInput, opts?: AutoOptions): Promise<AutoResult>;
  waitingWithSuggestions(): Promise<{ receipt: WaitingReceipt; suggestions: ScoredRow[] }[]>;
  linkReceipt(receiptId: string, txnId: string): Promise<Txn>;
  /** Balance checks and the rows that move balances from `from` on (for the net worth curve). */
  balanceHistory(from: string): Promise<{ snaps: Snapshot[]; rows: BalanceRow[] }>;
}

export function neonStore(db: Db, opts: NeonStoreOptions = {}): NeonStore {
  const f = opts.fetch;

  async function getTxn(id: string): Promise<Txn | null> {
    return (await load(db)).rows.find((r) => r.id === id) ?? null;
  }

  async function listTxns(from: string, to: string): Promise<Txn[]> {
    return (await load(db)).rows.filter((r) => r.date >= from && r.date <= to);
  }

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

  async function removeReceipt(by: { ledgerRow?: string; receiptId?: string }): Promise<RemoveResult> {
    if (by.ledgerRow && !UUID.test(by.ledgerRow)) return { removed: 0, pageIds: [], ledgerRow: by.ledgerRow };
    const l = await load(db);
    const docs = l.documents.filter((d) => live(d) && (by.ledgerRow ? d.txnId === by.ledgerRow : d.receiptId === by.receiptId));
    if (!docs.length) return { removed: 0, pageIds: [], ledgerRow: by.ledgerRow ?? null };
    const ids = new Set(docs.map((d) => d.id));
    const stmts = docs.map((d) => judge({ id: d.id, field: "ignore", value: true, by: "you" }));
    const rows = by.ledgerRow ? [by.ledgerRow] : [...new Set(docs.map((d) => d.txnId).filter((x): x is string => !!x))];
    const sharedBy = Math.max(1, ...docs.map((d) => parseSharedBy(d.sharedBy as any) ?? 1));
    let share: number | undefined;
    for (const id of rows) {
      const s = shareAfter(l, id, sharedBy, false, ids);
      const row = l.rows.find((r) => r.id === id);
      if (row) stmts.push(...setRow(l, row, s.next, "you"));
      share = s.share ?? share;
    }
    await write(db, stmts);
    return { removed: docs.flatMap(docItems).length, pageIds: [...ids], ledgerRow: rows[0] ?? null, share };
  }

  async function restoreReceipt(ids: string[]) {
    const l = await load(db);
    const docs = l.documents.filter((d) => d.removed && ids.includes(d.id));
    const stmts = docs.map((d) => judge({ id: d.id, field: "ignore", value: null, by: "you" }));
    const rows = [...new Set(docs.map((d) => d.txnId).filter((x): x is string => !!x))];
    const sharedBy = Math.max(1, ...docs.map((d) => parseSharedBy(d.sharedBy as any) ?? 1));
    let share: number | undefined;
    for (const id of rows) {
      const s = shareAfter(l, id, sharedBy, true, new Set());
      const row = l.rows.find((r) => r.id === id);
      if (row) stmts.push(...setRow(l, row, s.next, "you"));
      share = s.share ?? share;
    }
    await write(db, stmts);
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

  // ---------- balances ----------

  async function listSnapshots(): Promise<Snapshot[]> {
    return [...(await load(db)).snapshots].sort((a, b) => a.date.localeCompare(b.date) || a.created.localeCompare(b.created));
  }

  /** Your accounts (account things). A new user has none until they add some. */
  async function listAccounts(): Promise<AccountDef[]> {
    return accountsFrom((await load(db)).things);
  }

  /** Adds an account, or changes the one with the same name (its place in the list stays). */
  async function saveAccount(a: AccountDef): Promise<AccountDef> {
    const things = thingsOf(await load(db), "account");
    const cur = things.find((t) => t.name === a.name);
    const sort = cur?.data.sort ?? Math.max(0, ...things.map((t) => Number(t.data.sort ?? 0))) + 1;
    await write(db, [thingInsert({ type: "account", key: a.name, name: a.name, data: accountData(a, sort) })]);
    return (await listAccounts()).find((x) => x.name === a.name)!;
  }

  async function listBalanceRows(from: string): Promise<BalanceRow[]> {
    const l = await load(db);
    const names = new Set(rowBalanceNames(await listAccounts()));
    const facts = new Map(l.core.facts.map((x) => [x.id, x]));
    return l.rows
      .filter((t) => t.date > from && t.account && names.has(t.account))
      .map((t) => {
        const x = facts.get(t.id)!;
        return { date: t.date, account: t.account!, name: t.name, amount: t.origAmount ?? t.amountEur ?? 0, currency: t.origCurrency ?? "EUR", fee: Number(x.data.fee ?? 0), importId: x.externalId ?? "", kind: t.kind, to: t.to ?? null, notes: t.notes, amountEur: t.amountEur };
      }) as BalanceRow[];
  }

  const snapData = (s: { expected: number | null; gap: number | null; note?: string }) =>
    JSON.stringify(Object.fromEntries(Object.entries({ expected: s.expected, gap: s.gap, note: s.note || null }).filter(([, v]) => v != null)));

  async function createSnapshot(s: Omit<Snapshot, "id" | "created">): Promise<Snapshot> {
    const id = crypto.randomUUID();
    await write(db, [
      { text: "insert into facts (id, type, source, account, date, amount, currency, data) values ($1, 'balance', $2, $3, $4, $5, $6, $7::jsonb)", params: [id, s.source, s.account, s.date, s.balance, s.currency, snapData(s)] },
    ]);
    return (await load(db)).snapshots.find((x) => x.id === id)!;
  }

  // ---------- transfer matching ----------

  async function matchTransfers(from: string, dryRun: boolean) {
    const l = await load(db);
    const know = knowFrom(l.things);
    const pairedTo = new Map<string, string>();
    for (const t of l.rows) {
      const to = l.current("fact", t.id, "transfer")?.value;
      if (to) pairedTo.set(t.id, to);
    }
    const paired = new Set(pairedTo.values());
    const rows = l.rows.filter((t) => t.date >= from && ((t.kind === "Move" && !t.to) || t.about === "settlement"));
    const cands: MatchCandidate[] = rows.map((t) => ({
      id: t.id,
      account: t.account,
      date: t.date,
      amountEur: t.amountEur,
      kind: t.kind,
      to: t.to ?? null,
      name: t.bankName ?? t.name,
      settlement: t.about === "settlement",
      linked: pairedTo.has(t.id) || paired.has(t.id),
      linkedTo: pairedTo.has(t.id) ? [pairedTo.get(t.id)!] : [],
      reviewed: t.needsReview,
    }));
    const joint = new Set(know.accounts.filter((a) => a.joint).map((a) => a.name));
    const first = l.rows.filter((t) => joint.has(t.account ?? "")).map((t) => t.date).sort()[0];
    const plan = planMatch(cands, first ? `${first.slice(0, 7)}-01` : null, know);
    if (!dryRun) {
      const s: Statement[] = [];
      const byId = new Map(l.rows.map((t) => [t.id, t]));
      // Each change is one decision of the transfer step (undo puts the row back as it was).
      const dec = (id: string, next: Record<string, unknown>, reason: string) => s.push(...setRow(l, byId.get(id)!, next, "transfer", { batch: crypto.randomUUID(), confidence: 1, reason }));
      for (const fx of plan.fixes) dec(fx.id, { kind: fx.kind, to: null, review: null, ...(fx.category ? { category: fx.category } : {}), notes: fx.note }, fx.note);
      for (const [out, inn] of plan.pairs) dec(out, { transfer: inn }, "Same amount into your other account");
      for (const { id, to } of plan.savings) dec(id, { kind: "Move", to, review: null, notes: `To ${to} (no matching transfer found)` }, `To ${to}: no matching transfer found`);
      for (const id of plan.toFlag) s.push(...setRow(l, byId.get(id)!, { review: true }, "transfer"));
      for (const id of plan.paybacks) dec(id, { kind: "Spend", to: null, category: know.tags?.answers?.payback ?? null, notes: PAYBACK_NOTE }, PAYBACK_NOTE);
      await write(db, s);
    }
    return plan.summary;
  }

  const groupOf = (t: { id: string; name: string; data: Record<string, any> }): Group => ({ id: t.id, name: t.name, date: t.data.date ?? null, notes: t.data.notes ?? "" });

  async function saveGroup(id: string | null, input: GroupInput): Promise<Group> {
    const l = await load(db);
    const cur = id ? thingsOf(l, "event").find((t) => t.id === id && t.data.kind === "group") : undefined;
    if (id && !cur) throw new Error("No such group.");
    const data = { kind: "group", date: input.date !== undefined ? input.date : (cur?.data.date ?? null), notes: input.notes ?? cur?.data.notes ?? "" };
    const newId = id ?? crypto.randomUUID();
    await write(db, [cur ? thingUpdate(newId, { name: input.name, data }) : thingInsert({ id: newId, type: "event", name: input.name!, data })]);
    return groupOf(thingsOf(await load(db), "event").find((t) => t.id === newId)!);
  }

  async function rules(): Promise<MerchantRule[]> {
    return merchantRulesOf(await load(db));
  }

  const store: NeonStore = {
    db,
    fetch: f,
    isId: (id) => UUID.test(id),
    listTxns,

    async categoryOptions() {
      const l = await load(db);
      return [...new Set([...thingsOf(l, "category").map((t) => t.name), ...l.rows.map((r) => r.category).filter((c): c is string => !!c)])].sort();
    },

    async updateTxn(id: string, patch: TxnPatch) {
      const l = await load(db);
      const before = l.rows.find((r) => r.id === id);
      if (!before) throw new Error("not found");
      if (patch.group && !UUID.test(patch.group)) throw new Error("bad group id");
      if (patch.trip && !UUID.test(patch.trip)) throw new Error("bad trip id");
      const next: Record<string, unknown> = {};
      if (patch.name !== undefined && patch.name !== before.name) next.name = patch.name;
      if (patch.kind !== undefined) next.kind = patch.kind;
      if ("category" in patch) next.category = patch.category ?? null;
      // Only a Move has a "to": another kind clears it.
      // "@savings": the savings account your words for this row point to (your "savings" rules).
      if ("to" in patch) next.to = patch.to === "@savings" ? savingsAccount(`${before.bankName ?? before.name} ${before.notes}`, knowFrom(l.things)) : (patch.to ?? null);
      else if (patch.kind !== undefined && patch.kind !== "Move" && before.to) next.to = null;
      if (patch.needsReview !== undefined) next.review = patch.needsReview ? true : null;
      if (patch.share !== undefined) next.share = patch.share;
      if (patch.notes !== undefined) next.notes = patch.notes || null;
      if (patch.group !== undefined || patch.trip !== undefined) {
        let events: string[] = l.current("fact", id, "events")?.value ?? [];
        if (patch.group !== undefined) events = swapEvent(l, events, "group", patch.group);
        if (patch.trip !== undefined) events = swapEvent(l, events, "trip", patch.trip);
        next.events = events.length ? events : null;
      }
      const stmts: Statement[] = [];
      // Putting a row back to "needs review" (Undo in the Inbox) takes back your last answer about it.
      if (patch.needsReview === true) {
        const last = decisions(l).find((d) => d.txnId === id && d.step === "you" && !d.undone && d.applied && "kind" in d.result);
        if (last) stmts.push(undoBatch(last.id));
      }
      // Your answer about what the row is: one decision (rules are learned from these).
      const answer = (patch.kind !== undefined || "category" in patch || "to" in patch) && patch.needsReview !== true;
      if (answer) {
        const batch = crypto.randomUUID();
        const said = { kind: next.kind ?? before.kind, category: "category" in next ? next.category : before.category, to: "to" in next ? next.to : (next.kind ?? before.kind) === "Move" ? (before.to ?? null) : null };
        const { kind: _k, category: _c, to: _t, ...rest } = next;
        stmts.push(...judgeFields({ id, by: "you", batch, confidence: 1, reason: "Your answer" }, said), ...setRow(l, before, rest, "you"));
      } else stmts.push(...setRow(l, before, next, "you"));
      if (patch.category && !thingsOf(l, "category").some((t) => t.name === patch.category)) stmts.push(thingInsert({ type: "category", key: patch.category, name: patch.category }));
      await write(db, stmts);
      return (await getTxn(id))!;
    },

    async alreadyHave(rows: RawRow[]) {
      const facts = (await load(db)).core.facts;
      const ids = new Set(facts.filter((x) => x.type === "bank" && x.externalId).map((x) => x.externalId!));
      return new Set([...rows.filter((r) => ids.has(r.importId)).map((r) => r.importId), ...alreadySynced(rows, facts)]);
    },

    /**
     * Bank lines in, as facts: what the bank said, nothing decided. The rules step of the pipeline decides them
     * (see core/pipeline.ts). A row that already carries a decision (demo data, tests) keeps it, made by "import".
     */
    async importRows(rows: (RawRow & Partial<Pick<LedgerRow, "kind" | "category" | "to" | "share" | "needsReview" | "about">>)[]) {
      const l = await load(db);
      const existing = await store.alreadyHave(rows);
      const fresh: typeof rows = [];
      for (const r of rows) if (!existing.has(r.importId)) (existing.add(r.importId), fresh.push(r));
      const errors: string[] = [];
      let created = 0;
      const cats = new Set(thingsOf(l, "category").map((t) => t.name));
      for (let i = 0; i < fresh.length; i += 100) {
        const chunk = fresh.slice(i, i + 100);
        const stmts: Statement[] = [];
        for (const r of chunk) {
          const id = crypto.randomUUID();
          const data = Object.fromEntries(Object.entries({ bankText: r.name || "(no description)", origAmount: r.amount, origCurrency: r.currency, fee: r.fee || null, bankType: r.bankType || null, bankNotes: (!r.kind && r.notes) || null }).filter(([, v]) => v != null && v !== ""));
          stmts.push({
            text: "insert into facts (id, type, source, external_id, account, date, amount, currency, data) values ($1, 'bank', 'import', $2, $3, $4, $5, 'EUR', $6::jsonb)",
            params: [id, r.importId, r.account, r.date, r.amountEur, JSON.stringify(data)],
          });
          if (!r.kind) continue;
          const sure = !r.needsReview;
          stmts.push(
            ...judgeFields(
              { id, by: "import", batch: sure ? crypto.randomUUID() : null, confidence: sure ? 1 : null, reason: sure ? (r.notes ?? "") : "" },
              { kind: r.kind, category: r.category ?? null, share: r.share ?? 1, ...(r.to ? { to: r.to } : {}), ...(r.notes ? { notes: r.notes } : {}), ...(r.needsReview ? { review: true } : {}), ...(r.about ? { about: r.about } : {}) },
            ),
          );
          if (r.category && !cats.has(r.category)) (cats.add(r.category), stmts.push(thingInsert({ type: "category", key: r.category, name: r.category })));
        }
        try {
          await write(db, stmts);
          created += chunk.length;
        } catch (e) {
          errors.push(`${chunk[0].date}…: ${(e as Error).message}`);
        }
      }
      return { created, skipped: rows.length - fresh.length, errors };
    },

    matchTransfers,

    async listGroups(): Promise<GroupSummary[]> {
      const l = await load(db);
      const groups = thingsOf(l, "event").filter((t) => t.data.kind === "group").map(groupOf);
      return groups
        .sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""))
        .map((g) => summarizeGroup(g, l.rows.filter((t) => t.group === g.id)));
    },

    createGroup: (input: GroupInput) => saveGroup(null, input),
    updateGroup: (id: string, input: GroupInput) => saveGroup(id, input),

    listAccounts,
    saveAccount,
    async saveCategory(name, set) {
      const l = await load(db);
      const cats = thingsOf(l, "category");
      const cur = cats.find((t) => t.name === name);
      const data: Record<string, unknown> = { ...(cur?.data ?? {}) };
      for (const k of ["apart", "everyday", "answer"] as const) if (k in set) set[k] ? (data[k] = set[k]) : delete data[k];
      const stmts: Statement[] = [];
      // One category per answer: giving it to this one takes it from any other.
      if (set.answer) for (const t of cats) if (t.name !== name && t.data.answer === set.answer) { const { answer: _a, ...rest } = t.data; stmts.push(thingUpdate(t.id, { data: rest })); }
      stmts.push(cur ? thingUpdate(cur.id, { data }) : thingInsert({ type: "category", key: name, name, data }));
      await write(db, stmts);
    },
    listRules: rules,
    async listRuleItems() {
      return ruleItems((await load(db)).things);
    },
    async setRuleItem(id, set) {
      const items = ruleItems((await load(db)).things);
      const cur = items.find((r) => r.id === id);
      if (!cur) return null;
      const stmts: Statement[] = [];
      if (set.on !== undefined) stmts.push(thingUpdate(id, { archived: !set.on }));
      if (set.move) {
        // Renumber the list 0..n in its shown order, with this rule swapped with its neighbour.
        const list = items.filter((r) => r.list === cur.list);
        const i = list.indexOf(cur);
        const j = set.move === "up" ? i - 1 : i + 1;
        if (j >= 0 && j < list.length) [list[i], list[j]] = [list[j], list[i]];
        const things = new Map((await load(db)).things.map((t) => [t.id, t]));
        list.forEach((r, n) => { if (r.order !== n || r === cur) stmts.push(thingUpdate(r.id, { data: { ...things.get(r.id)!.data, order: n } })); });
      }
      await write(db, stmts);
      return ruleItems((await load(db)).things).find((r) => r.id === id)!;
    },
    async saveRule(rule) {
      const cur = (await rules()).find((r) => r.merchant === rule.merchant);
      const id = cur?.id ?? crypto.randomUUID();
      const value = { id, kind: rule.kind, category: rule.category ?? null, ...(rule.to ? { to: rule.to } : {}), share: rule.share ?? null };
      await write(db, [judge({ subject: "merchant", id: rule.merchant, field: "rule", value, by: "you" })]);
      return (await rules()).find((r) => r.id === id)!;
    },
    async deleteRule(id) {
      const r = (await rules()).find((x) => x.id === id);
      if (r) await write(db, [judge({ subject: "merchant", id: r.merchant, field: "rule", value: null, by: "you" })]);
    },

    async loadBalances(today, fx) {
      const snaps = await listSnapshots();
      const from = oldestBase(snaps);
      const [rows, rates, defs] = await Promise.all([from ? listBalanceRows(from) : Promise.resolve([]), fetchRates(fx ?? f), listAccounts()]);
      return { snaps, rows, summary: summarize(snaps, rows, rates.rates, rates.date, today, defs) };
    },
    createSnapshot,
    async archiveSnapshot(id, archived) {
      const l = await load(db);
      if (!UUID.test(id) || !l.core.facts.some((x) => x.id === id && x.type === "balance")) throw new Error("that is not a balance snapshot");
      await write(db, [judge({ id, field: "ignore", value: archived ? true : null, by: "you" })]);
      const fact = (await load(db)).core.facts.find((x) => x.id === id)!;
      return { id, account: fact.account as Snapshot["account"], date: fact.date, balance: fact.amount ?? 0, currency: fact.currency, source: fact.source as Snapshot["source"], expected: fact.data.expected ?? null, gap: fact.data.gap ?? null, note: fact.data.note ?? "", created: fact.created };
    },
    async saveStatementBalances(found: StatementBalance[], dryRun = false) {
      if (!found.length) return [];
      const snaps = await listSnapshots();
      const from = oldestBase(snaps, found.map((x) => x.date).sort().at(-1));
      const rows = from ? await listBalanceRows(from) : [];
      const defs = await listAccounts();
      const out: (Omit<Snapshot, "id" | "created"> & { saved: boolean })[] = [];
      for (const x of found) {
        const dup = snaps.find((s) => s.account === x.account && s.date === x.date && s.source === "Statement");
        const snap = makeSnapshot(dup ? snaps.filter((s) => s !== dup) : snaps, rows, { ...x, note: "Closing balance from the imported statement" }, "Statement", defs);
        // Same day again: a different number is the later (fuller) one, e.g. the bank's end of day after a midday balance.
        const changedBalance = !!dup && Math.abs(dup.balance - x.balance) >= 0.005;
        if (!dryRun && !dup) snaps.push(await createSnapshot(snap));
        else if (!dryRun && changedBalance) {
          await write(db, [{ text: "update facts set amount = $2, data = $3::jsonb, updated_at = now() where id = $1", params: [dup!.id, snap.balance, snapData({ ...snap, note: dup!.note })] }]);
          Object.assign(dup!, { balance: snap.balance, expected: snap.expected, gap: snap.gap });
        }
        out.push({ ...snap, saved: !dryRun && (!dup || changedBalance) });
      }
      return out;
    },

    linkedItemIds,
    rowReceipt,
    sameReceiptSaved,
    saveReceipt,
    removeReceipt,
    restoreReceipt,
    async know() {
      return knowFrom((await load(db)).things);
    },
    linkWaitingReceipts,
    async waitingWithSuggestions() {
      return waitingWithSuggestions();
    },
    linkReceipt,
    async balanceHistory(from) {
      const snaps = await listSnapshots();
      const base = oldestBase(snaps);
      const start = base && base < from ? base : from;
      return { snaps, rows: await listBalanceRows(start) };
    },
    autoReceipt: (ai, input, o) => autoReceiptWith(store, ai, input, o),
  };
  return store;
}

