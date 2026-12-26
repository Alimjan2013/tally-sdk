/**
 * Which bank row a receipt, invoice or booking belongs to: every unlinked payment in a
 * window that depends on the document is scored on reference, merchant, amount and date.
 * The best one links on its own when it is clearly ahead; otherwise the top few are
 * offered in the Inbox. (Issue #76.)
 */
import { DAY, addDays } from "../util";
import { isExchange, isSaving, isTransfer, type Txn } from "../report";

export type DocKind = "receipt" | "invoice" | "booking" | "transfer" | "other";

export interface MatchDoc {
  date: string;
  /** Amount in the document's currency (positive). */
  total: number;
  currency?: string;
  /** Your home currency (default EUR): a document in another one is matched by the bank's original amount or by `rate`. */
  home?: string;
  /** Units of your home currency per unit of `currency` on the document's date. */
  rate?: number | null;
  store?: string;
  kind?: DocKind | null;
  /** Invoice or booking reference printed on the document. */
  ref?: string | null;
  dueDate?: string | null;
  /** No date was printed: the date is the day it was sent, so the payment may be weeks older. */
  dateGuessed?: boolean;
  /** Money received (a transfer to you). */
  incoming?: boolean;
}

export interface ScoredRow {
  id: string;
  date: string;
  name: string;
  account: string | null;
  amountHome: number;
  score: number;
  /** The amount fits exactly (in EUR, or in the document's currency). */
  exact: boolean;
  /** Short reasons, e.g. ["same amount", "same merchant", "5 days after the invoice date"]. */
  why: string[];
}

const dayDiff = (a: string, b: string) => Math.round((Date.parse(a) - Date.parse(b)) / DAY);

/** Days before and after the document date in which its payment can be. */
export function docWindow(doc: Pick<MatchDoc, "date" | "kind" | "dueDate" | "dateGuessed">): { from: string; to: string } {
  if (doc.dateGuessed) return { from: addDays(doc.date, -30), to: addDays(doc.date, 4) };
  switch (doc.kind) {
    case "invoice": {
      // Paid from a few days before the invoice date (card charged first) to a week after the due date.
      const due = doc.dueDate && doc.dueDate >= doc.date ? doc.dueDate : addDays(doc.date, 30);
      return { from: addDays(doc.date, -3), to: addDays(due, 7) };
    }
    case "booking":
      // The confirmation's date is the booking day; a deposit or the card charge can come later.
      return { from: addDays(doc.date, -5), to: addDays(doc.date, 30) };
    case "receipt":
      return { from: addDays(doc.date, -1), to: addDays(doc.date, 4) };
    default:
      return { from: addDays(doc.date, -4), to: addDays(doc.date, 14) };
  }
}

const COMPANY = new Set(["oy", "oyj", "ab", "ltd", "inc", "llc", "gmbh", "as", "aps", "plc", "the", "and", "ky", "tmi", "co", "com", "www", "fi", "eu"]);
/** Card processors that put their own prefix before the merchant ("PTL*Telco Mobile", "SumUp *Cafe"). */
const PREFIX = /^(ptl|sumup|zettle|izettle|sq|paypal|pp|nets|vfi|klarna|stripe|google|apple)$/;

/** Merchant words worth comparing: lower case, no company forms, numbers or processor prefixes. */
export function merchantWords(s: string | undefined | null): string[] {
  if (!s) return [];
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .split(/[^a-z一-鿿]+/)
    .filter((w) => (w.length >= 3 || /^[一-鿿]{2}$/.test(w)) && !COMPANY.has(w) && !PREFIX.test(w));
}

/** How well a document's merchant fits a bank text, 0–1. "Telco Mobile Oy" ~ "PTL*Telco Mobile" = 1. */
export function merchantFit(store: string | undefined, bankText: string): number {
  const a = merchantWords(store);
  const b = merchantWords(bankText);
  if (!a.length || !b.length) return 0;
  const hit = (w: string) => b.some((x) => x === w || (w.length >= 4 && x.length >= 4 && (x.startsWith(w) || w.startsWith(x))));
  const hits = a.filter(hit).length;
  if (!hits) return 0;
  // The first word is usually the brand: matching it counts most.
  return Math.min(1, (hit(a[0]) ? 0.7 : 0.4) + (hits / a.length) * 0.3);
}

/** Two shop names that both say something and share no word. A name with nothing to compare could be the same shop. */
export const otherMerchant = (a: string | undefined | null, b: string | undefined | null): boolean =>
  merchantWords(a ?? undefined).length > 0 && merchantWords(b ?? undefined).length > 0 && merchantFit(a ?? undefined, b ?? "") === 0;

const digits = (s: string) => s.replace(/\D/g, "");
/** The document's reference shows up in the bank text (numbers compared without spaces). */
export function refFound(ref: string | null | undefined, bankText: string): boolean {
  if (!ref) return false;
  const d = digits(ref);
  if (d.length >= 5 && digits(bankText).includes(d)) return true;
  const plain = ref.toLowerCase().replace(/\s+/g, "");
  return plain.length >= 5 && bankText.toLowerCase().replace(/\s+/g, "").includes(plain);
}

function dateScore(doc: MatchDoc, rowDate: string): { points: number; why: string } {
  const d = dayDiff(rowDate, doc.date);
  const label = d === 0 ? "same day" : d > 0 ? `${d} ${d === 1 ? "day" : "days"} after` : `${-d} ${d === -1 ? "day" : "days"} before`;
  if (doc.dateGuessed) return { points: Math.max(0, 15 - Math.abs(d) * 0.5), why: `${label} the day it was sent` };
  if (doc.kind === "invoice") {
    const due = doc.dueDate && doc.dueDate >= doc.date ? doc.dueDate : null;
    if (due && Math.abs(dayDiff(rowDate, due)) <= 2) return { points: 20, why: "paid on the due date" };
    if (d >= 0 && (!due || rowDate <= due)) return { points: Math.max(8, 18 - d * 0.5), why: `${label} the invoice date` };
    return { points: Math.max(0, 8 - Math.abs(d)), why: `${label} the invoice date` };
  }
  if (doc.kind === "booking") return { points: d >= 0 ? Math.max(5, 18 - d * 0.5) : Math.max(0, 12 - Math.abs(d) * 2), why: `${label} the booking` };
  if (doc.kind === "receipt") return { points: Math.max(0, 20 - Math.max(0, Math.abs(d) - 1) * 3), why: label };
  return { points: Math.max(0, 20 - Math.abs(d) * 2), why: label };
}

/**
 * Scores every bank row in `rows` (the caller passes rows from docWindow()) for this document,
 * best first. `taken` holds rows that already have a document; they are left out.
 */
export function scoreRows(rows: Txn[], doc: MatchDoc, taken: Set<string> = new Set()): ScoredRow[] {
  const foreign = !!doc.currency && doc.currency !== (doc.home ?? "EUR");
  const est = foreign ? (doc.rate ? doc.total * doc.rate : null) : doc.total;
  const { from, to } = docWindow(doc);
  const out: ScoredRow[] = [];
  for (const r of rows) {
    if (r.amountHome == null || !r.account || taken.has(r.id) || r.receiptItems) continue;
    if (doc.incoming ? r.amountHome <= 0 : r.amountHome >= 0) continue;
    if (isExchange(r) || (doc.kind !== "transfer" && (isTransfer(r) || isSaving(r)) && !doc.incoming)) continue;
    if (r.date < from || r.date > to) continue;
    const bank = `${r.bankName ?? ""} ${r.name}`;
    const amount = Math.abs(r.amountHome);
    const why: string[] = [];
    let score = 0;
    let exact = false;

    const ref = refFound(doc.ref, bank);
    if (ref) (score += 60), why.push("reference number matches");

    // Amount: exact in EUR (or in the document's own currency) is best.
    if (!foreign && Math.abs(amount - doc.total) <= 0.015) (score += 50), (exact = true), why.push("same amount");
    else if (foreign && r.origCurrency === doc.currency && r.origAmount != null && Math.abs(Math.abs(r.origAmount) - doc.total) <= 0.015)
      (score += 50), (exact = true), why.push(`same ${doc.currency} amount`);
    else if (foreign && r.origCurrency !== doc.currency && est != null && Math.abs(amount - est) <= Math.max(0.1, est * 0.03)) (score += 38), (exact = true), why.push("same amount after exchange");
    else if (est != null && Math.abs(amount - est) <= Math.max(0.5, est * 0.02)) (score += 22), why.push("amount within 2%");
    else if (!ref) continue; // without the reference, a different amount is a different payment

    const fit = merchantFit(doc.store, bank);
    if (fit > 0) (score += Math.round(30 * fit)), why.push(fit >= 0.7 ? "same merchant" : "similar merchant");

    const ds = dateScore(doc, r.date);
    score += ds.points;
    why.push(ds.why);
    out.push({ id: r.id, date: r.date, name: r.name, account: r.account, amountHome: r.amountHome, score: Math.round(score), exact, why });
  }
  return out.sort((a, b) => b.score - a.score || Math.abs(dayDiff(a.date, doc.date)) - Math.abs(dayDiff(b.date, doc.date)));
}

/** Least score to link on its own, and how far ahead of the next row it must be. */
export const LINK_SCORE = 70;
export const LINK_MARGIN = 15;

/**
 * The row to link without asking, or null. It links when its score is high and clearly ahead,
 * or (as before) when it is the only payment with the exact amount.
 */
export function pickRow(scored: ScoredRow[]): { row: ScoredRow; confidence: number } | null {
  const [top, next] = scored;
  if (!top) return null;
  const margin = top.score - (next?.score ?? 0);
  if (top.score >= LINK_SCORE && margin >= LINK_MARGIN) return { row: top, confidence: Math.min(0.99, 0.6 + top.score / 300 + margin / 300) };
  if (top.exact && scored.filter((s) => s.exact).length === 1 && (!next || margin >= LINK_MARGIN)) return { row: top, confidence: 0.85 };
  return null;
}
