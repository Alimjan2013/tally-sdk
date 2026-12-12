/**
 * Receipts: a photo goes to an OpenAI GPT model, which reads the line items (translated to
 * English), then the items are saved (receipt_items), linked to the matching bank row.
 */
import { askObject, type OpenAIOptions, type UserContent } from "./ai";
export type { OpenAIOptions } from "./ai";
import { DAY, addDays } from "./util";
import { FILE_KEY } from "./files";
import { z } from "zod";
import { rowNameFor } from "./row-name";
import { shareOf, type AccountDef } from "./accounts";
export { rowNameFor };
import { isExchange, isSaving, isTransfer, type Txn } from "./report";

export const SUB_CATEGORIES = ["Dairy", "Meat & fish", "Fruit & veg", "Bakery", "Snacks & sweets", "Drinks", "Household", "Travel", "Services", "Other"] as const;
export const DOC_KINDS = ["receipt", "invoice", "booking", "transfer", "other"] as const;
export type SubCategory = (typeof SUB_CATEGORIES)[number];

/** Default model; override with the OPENAI_MODEL var. */
export const DEFAULT_MODEL = "gpt-5-mini";

export const ReceiptSchema = z.object({
  kind: z.enum(DOC_KINDS),
  summary: z.string().describe("One short English line: what was paid for and the useful details"),
  incoming: z.boolean().describe("True only when the user received the money"),
  store: z.string().describe("Store or chain name as printed, e.g. 'K-Market Kamppi'"),
  date: z.string().nullable().describe("Purchase date as YYYY-MM-DD, or null if it can't be read"),
  currency: z.string().describe("ISO currency code of the amounts"),
  total: z.number().nullable().describe("The amount actually paid (YHTEENSÄ / total), or null if not visible"),
  reference: z.string().nullable().describe("Invoice number, payment reference or booking reference, or null"),
  dueDate: z.string().nullable().describe("Due date of an invoice as YYYY-MM-DD, or null"),
  items: z.array(
    z.object({
      item: z.string().describe("Short English description of the product type, no brand names"),
      original: z.string().describe("The line exactly as printed on the receipt"),
      price: z.number().describe("Line total; discounts and deposit refunds are negative"),
      discount: z.boolean().describe("True for discount / campaign / alennus lines"),
      subCategory: z.enum(SUB_CATEGORIES),
    }),
  ),
});
type Read = z.infer<typeof ReceiptSchema>;
/** What the model returns, with the two optional-in-practice fields left out-able (demo and test receipts). */
export type Receipt = Omit<Read, "reference" | "dueDate"> & { reference?: string | null; dueDate?: string | null };
export type ReceiptItem = Receipt["items"][number];

const SYSTEM = `You read payment documents and turn them into structured data. Many are grocery receipts in any language, but they can also be invoice or top-up emails (OpenAI, Apple, Spotify), bank transfer details, hotel / flight / event bookings, or anything else that shows a payment.

kind: receipt (shop or restaurant receipt), invoice (bill, subscription or top-up email), booking (hotel, flight, train, event), transfer (bank transfer or payment details between people or accounts), other.

summary: one short English line a person would want next to the bank row, with the details that matter, e.g. "OpenAI API credit top-up, card *1111", "Hotel Puerto, Lisbon 15–24 Dec, 4 guests, ref ABC123", "Rent December to Avara, ref 1234", "Groceries". No amounts unless they add something.

incoming: true only if the money was received by the person who sent the document (a transfer to them). Purchases, bills and bookings are false.

store: the shop, company, or the other person / account for a transfer.

Items:
- Receipts: one entry per purchased line. Translate each item to clear English and describe the type of product, not the brand ("oat milk", not "Oatly iKaffe"). If a line shows quantity × unit price, use the line total.
- Discounts (e.g. ALENNUS, PLUSSA-ETU, KAMPANJA, Rabatt, "-" lines) are their own entries with a negative price and discount = true. Bottle deposits (e.g. PANTTI, Pfand) are positive lines in Drinks; deposit refunds are negative.
- Skip subtotals, VAT tables, payment card lines, bonus/loyalty summaries and change.
- Invoices, bookings, transfers and other documents: one entry per charged line, or a single entry for the whole amount (e.g. "API credits", "Hotel, 9 nights", "Transfer to Mikko").
- Keep the original line text in "original". price is in the document currency; items add up to total.
- subCategory: Dairy (milk, cheese, yoghurt, eggs, butter), Meat & fish, Fruit & veg, Bakery (bread, pastries), Snacks & sweets, Drinks (incl. coffee, tea, deposits), Household (cleaning, toiletries, paper, bags), Travel (hotels, flights, trains, taxis, tickets), Services (software, subscriptions, API credits, phone, fees, transfers), Other (ready meals, pasta, rice, spices, anything else).

total is the amount paid (Total, Charged, Amount, YHTEENSÄ, Summe, ...). currency is the ISO code of that amount ($ is USD).
date is the payment or booking date as YYYY-MM-DD (not the travel dates). Many countries write dates as DD.MM.YYYY. If only a time like "2:30 PM" is shown, date is null.
reference: for invoices the invoice number or payment reference, for bookings the booking reference; null for shop receipts or when none is printed.
dueDate: an invoice's due date as YYYY-MM-DD, otherwise null.
If the input shows no payment at all, return an empty items list and null total.`;

export type ImageType = "image/jpeg" | "image/png" | "image/webp" | "image/gif";
export const IMAGE_TYPES: ImageType[] = ["image/jpeg", "image/png", "image/webp", "image/gif"];

/** One photo of a receipt. A long receipt can be sent as several, read together as one receipt. */
export interface Photo {
  data: ArrayBuffer;
  type: ImageType;
}
/** A PDF attachment (invoices and booking confirmations sent by email). */
export interface Pdf {
  name: string;
  data: ArrayBuffer;
}
/** Everything one email (or upload) holds about one payment: its text, photos and PDFs together. */
export interface DocInput {
  text?: string;
  photos?: Photo[];
  pdfs?: Pdf[];
}
export type ReceiptInput = ArrayBuffer | string | Photo[] | DocInput;
export const isDocInput = (x: unknown): x is DocInput =>
  !!x && typeof x === "object" && !(x instanceof ArrayBuffer) && !Array.isArray(x) && ("text" in x || "photos" in x || "pdfs" in x);
/** Most photos of one receipt read together. */
export const MAX_PHOTOS = 8;

const MULTI_PHOTO = (n: number) =>
  `These ${n} photos are parts of ONE long receipt, usually in order from top to bottom (if not, use the content to put them in order). Read them together and return one receipt.
Neighbouring photos usually overlap: a line that shows at the bottom of one photo and again at the top of the next (same text and price) is ONE line, so list it only once. Only list a line twice when it is really printed twice in the receipt (for example the same product bought twice, on two separate lines inside one photo).
The store and date are usually in the first photo, the total (YHTEENSÄ) and payment in the last. The items must add up to that total; if they don't, look again for lines you counted twice or missed.`;

/** Longest receipt text accepted (OCR output of a very long receipt is ~5k characters). */
export const MAX_TEXT = 20_000;

/**
 * Send one receipt to the OpenAI model and get the parsed items back. The receipt is either
 * a photo, or text already read from a photo (for example iPhone "Extract Text from Image").
 */
export async function readReceipt(opts: OpenAIOptions, input: ReceiptInput, mediaType: ImageType = "image/jpeg"): Promise<Receipt> {
  const image = (p: Photo): ImagePart => ({ type: "image", image: new Uint8Array(p.data), mediaType: p.type, providerOptions: { openai: { imageDetail: "high" } } });
  if (isDocInput(input)) return readDocument(opts, input, image);
  const photos: Photo[] = typeof input === "string" ? [] : Array.isArray(input) ? input : [{ data: input, type: mediaType }];
  const content =
    typeof input === "string"
      ? [{ type: "text" as const, text: `Read this document. The text may have been read from a photo by OCR, so spacing, line order or single characters may be off; use the prices and the total to make sense of it. A long receipt may have been photographed in parts, so the same lines can show up twice where the parts overlap: list each line once.\n\n${input.slice(0, MAX_TEXT)}` }]
      : photos.length === 1
        ? [{ type: "text" as const, text: "Read this document." }, image(photos[0])]
        : [{ type: "text" as const, text: MULTI_PHOTO(photos.length) }, ...photos.map(image)];
  return askModel(opts, content);
}

/** An email: its text plus any photos and PDFs, read together as one payment document. */
async function readDocument(opts: OpenAIOptions, doc: DocInput, image: (p: Photo) => ImagePart): Promise<Receipt> {
  const content: UserContent = [
    {
      type: "text",
      text: `Read this payment document. It came by email: the email text is below, and any attached photos or PDFs follow. Attachments are usually the receipt, invoice or booking itself; use the email text for what the attachments don't say (date, total, what it was for). Ignore forwarding headers, signatures, adverts and links. If there is no payment in it, return no items and a null total.\n\n${(doc.text ?? "").slice(0, MAX_TEXT)}`,
    },
    ...(doc.photos ?? []).slice(0, MAX_PHOTOS).map(image),
    ...(doc.pdfs ?? []).slice(0, 4).map((p) => ({ type: "file" as const, data: new Uint8Array(p.data), mediaType: "application/pdf", filename: p.name || "document.pdf" })),
  ];
  return askModel(opts, content);
}

async function askModel(opts: OpenAIOptions, content: UserContent): Promise<Receipt> {
  return tidy(await askObject(opts, { system: SYSTEM, content, schema: ReceiptSchema, name: "receipt", fallbackModel: DEFAULT_MODEL }));
}

type ImagePart = { type: "image"; image: Uint8Array; mediaType: string; providerOptions: { openai: { imageDetail: "high" } } };

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Clean up the model's answer. Money in is always negative (refunds, transfers received), so
 * `incoming` and a negative total mean the same thing everywhere after this. A date more than
 * 3 days in the future is a misread (usually the year) and is dropped.
 */
export function tidy(r: Receipt, now = Date.now()): Receipt {
  let date = r.date && /^\d{4}-\d{2}-\d{2}$/.test(r.date) && !Number.isNaN(Date.parse(r.date)) ? r.date : null;
  if (date && Date.parse(date) > now + 3 * 86_400_000) date = null;
  const sum = r.items.reduce((a, i) => a + i.price, 0);
  const flip = !!r.incoming && (r.total ?? sum) > 0;
  const incoming = flip || (r.total ?? sum) < 0;
  const sign = flip ? -1 : 1;
  return {
    ...r,
    date,
    incoming,
    summary: (r.summary ?? "").trim().slice(0, 300),
    reference: r.reference?.trim().slice(0, 80) || null,
    dueDate: r.dueDate && /^\d{4}-\d{2}-\d{2}$/.test(r.dueDate) ? r.dueDate : null,
    currency: (r.currency || "EUR").toUpperCase().replace("$", "USD").replace("€", "EUR").slice(0, 3),
    total: r.total == null ? null : round2(sign * r.total),
    items: r.items.map((i) => ({ ...i, item: i.item.trim(), price: round2(sign * i.price), discount: i.discount || (i.price < 0 && /alennus|etu|kampanja|discount/i.test(i.original)) })),
  };
}

export const itemsSum = (items: { price: number }[]) => round2(items.reduce((s, i) => s + i.price, 0));

// ---------- matching a receipt to its bank row ----------

export interface Candidate {
  id: string;
  date: string;
  name: string;
  account: string | null;
  amountEur: number;
  /** Amount equals the receipt total to the cent (EUR, or the original currency). */
  exact: boolean;
  /** How many items are already linked to this row. */
  linkedItems?: number;
}


export interface MatchOptions {
  /** Document currency; anything but EUR is matched on the bank's original amount or by exchange rate. */
  currency?: string;
  /** EUR per 1 unit of `currency` on that day (from fxRate). */
  rate?: number | null;
  /** Money received instead of paid (default: total is negative). */
  incoming?: boolean;
  /** Also consider Move rows between your accounts and into savings (for transfer documents). */
  anyKind?: boolean;
  /** How many days before `date` a payment may be (default 4; 30 when the document had no date). */
  daysBefore?: number;
}

/**
 * Bank rows that could be this document: money out (or in) within 4 days of its date.
 * Same amount first (closest date first), then same-week rows, up to `limit`.
 * A foreign-currency document matches a row with the same original amount and currency, or,
 * failing that, a EUR amount within 3% of the converted total (card exchange margins).
 */
export function findCandidates(rows: Txn[], date: string, total: number | null, limit = 8, m: MatchOptions = {}): Candidate[] {
  const t = Date.parse(date);
  const foreign = !!m.currency && m.currency !== "EUR";
  const est = total == null ? null : foreign ? (m.rate ? total * m.rate : null) : total;
  const incoming = m.incoming ?? (total != null && total < 0);
  if (total != null) total = Math.abs(total);
  const scored = rows
    .filter((r) => r.amountEur != null && (incoming ? r.amountEur > 0 : r.amountEur < 0))
    .filter((r) => !isExchange(r) && (m.anyKind || !(isTransfer(r) || isSaving(r))))
    .filter((r) => Date.parse(r.date) - t <= 4 * DAY && t - Date.parse(r.date) <= (m.daysBefore ?? 4) * DAY)
    .map((r) => {
      const amount = Math.abs(r.amountEur!);
      let exact = false;
      if (total != null && !foreign) exact = Math.abs(amount - total) <= 0.015;
      else if (total != null) {
        const sameOrig = r.origCurrency === m.currency && r.origAmount != null && Math.abs(Math.abs(r.origAmount) - total) <= 0.015;
        exact = sameOrig || (r.origCurrency !== m.currency && est != null && Math.abs(amount - est) <= Math.max(0.1, est * 0.03));
      }
      return {
        c: { id: r.id, date: r.date, name: r.name, account: r.account, amountEur: r.amountEur!, exact },
        days: Math.abs(Date.parse(r.date) - t) / DAY,
        diff: est == null ? 0 : Math.abs(amount - est),
      };
    });
  scored.sort((a, b) => Number(b.c.exact) - Number(a.c.exact) || a.days - b.days || a.diff - b.diff);
  return scored.slice(0, limit).map((s) => s.c);
}

/** EUR per 1 unit of `currency` on `date` (ECB rates via frankfurter.app), or null if unknown. */
export async function fxRate(currency: string, date: string, f: typeof fetch = fetch): Promise<number | null> {
  if (!currency || currency === "EUR") return 1;
  if (!/^[A-Z]{3}$/.test(currency)) return null;
  try {
    const res = await f(`https://api.frankfurter.app/${date}?from=${currency}&to=EUR`);
    if (!res.ok) return null;
    const data: any = await res.json();
    return typeof data?.rates?.EUR === "number" ? data.rates.EUR : null;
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

// ---------- saving items ----------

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

export interface SaveItem {
  item: string;
  price: number;
  discount: boolean;
  subCategory: string;
}
export interface SaveRequest {
  date: string;
  ledgerRow: string | null;
  items: SaveItem[];
  /** Delete items already linked to this row first (re-scanning a receipt). */
  replace: boolean;
  /** Store name, shown in the heading of the item table on the payment page. */
  store?: string;
  /** Amount paid on the receipt; used to find the bank row later if none was picked. */
  total?: number | null;
  /** People splitting the receipt; when over 1, the payment's Share becomes 1/N. */
  sharedBy?: number;
  /** Document currency (default EUR). Prices and total are in it; they are saved in EUR. */
  currency?: string;
  /** EUR amount of the linked bank row, used to convert a foreign-currency document exactly. */
  eurTotal?: number | null;
  /** One-line summary, added to the payment's Notes. */
  note?: string;
  /** No date on the document (Date is when it was sent): match payments up to 30 days earlier. */
  dateGuessed?: boolean;
  /**
   * Name for the linked bank row (the bank's text is kept in "Bank text"). From the Receipts page
   * this is what the person saw and kept, so it replaces even a name they set before.
   */
  rowName?: string;
  /** Rename even a row the person renamed before (set for names sent from the Receipts page). */
  renameForce?: boolean;
  /** Where the document came from (web, shortcut, email). */
  source?: string;
  /** Original file(s) in R2. */
  fileKey?: string;
  /** receipt, invoice, booking, transfer or other: decides the dates its payment can have. */
  docKind?: string;
  /** Invoice or booking reference printed on it. */
  docRef?: string;
  /** Invoice due date, YYYY-MM-DD. */
  dueDate?: string;
}

export function validateSave(body: any): SaveRequest | string {
  if (!body || typeof body !== "object") return "body must be a JSON object";
  if (typeof body.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(body.date)) return "date must be YYYY-MM-DD";
  if (body.ledgerRow != null && (typeof body.ledgerRow !== "string" || !/^[0-9a-f-]{32,36}$/i.test(body.ledgerRow))) return "ledgerRow must be a row id or null";
  if (!Array.isArray(body.items) || !body.items.length) return "items must be a non-empty list";
  if (body.items.length > 150) return "too many items";
  const items: SaveItem[] = [];
  for (const i of body.items) {
    if (!i || typeof i.item !== "string" || !i.item.trim()) return "every item needs a description";
    if (typeof i.price !== "number" || !Number.isFinite(i.price) || Math.abs(i.price) > 10_000) return `bad price for "${i.item}"`;
    items.push({ item: i.item.trim().slice(0, 200), price: round2(i.price), discount: !!i.discount, subCategory: SUB_CATEGORIES.includes(i.subCategory) ? i.subCategory : "Other" });
  }
  const store = typeof body.store === "string" ? body.store.trim().slice(0, 100) : undefined;
  const total = typeof body.total === "number" && Number.isFinite(body.total) ? round2(body.total) : null;
  if (body.sharedBy != null && body.sharedBy !== "" && parseSharedBy(body.sharedBy) === undefined) return "sharedBy must be a whole number from 1 to 20";
  const sharedBy = parseSharedBy(body.sharedBy);
  const currency = typeof body.currency === "string" && /^[A-Za-z]{3}$/.test(body.currency) ? body.currency.toUpperCase() : "EUR";
  const eurTotal = typeof body.eurTotal === "number" && Number.isFinite(body.eurTotal) ? Math.abs(round2(body.eurTotal)) : null;
  const note = typeof body.note === "string" ? body.note.trim().slice(0, 300) : "";
  const rowName = typeof body.rowName === "string" ? body.rowName.trim().slice(0, 200) : "";
  const docKind = (DOC_KINDS as readonly string[]).includes(body.docKind) ? (body.docKind as string) : undefined;
  const docRef = typeof body.docRef === "string" && body.docRef.trim() ? body.docRef.trim().slice(0, 80) : undefined;
  const dueDate = typeof body.dueDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.dueDate) ? body.dueDate : undefined;
  const fileKey = typeof body.fileKey === "string" && FILE_KEY.test(body.fileKey) ? body.fileKey : undefined;
  return { date: body.date, ledgerRow: body.ledgerRow ?? null, items, replace: !!body.replace, store: store || undefined, total, sharedBy, currency, eurTotal, note: note || undefined, rowName: rowName || undefined, renameForce: !!rowName, docKind, docRef, dueDate, fileKey };
}

export interface RowReceipt {
  /** Original photos / PDFs / emails in R2 (one key per document). */
  fileKeys?: string[];
  store?: string;
  date?: string;
  total: number;
  sharedBy?: number;
  currency?: string;
  items: (SaveItem & { id: string })[];
}

// ---------- removing a receipt, and bringing it back (undo) ----------

/** The Share a payment has with no receipt splitting it: half on the joint account, else all. */
export const defaultShare = (account: string | null | undefined, defs: AccountDef[]) => shareOf(account, defs);

export interface RemoveResult {
  removed: number;
  /** Archived item pages; send them to restoreReceipt to undo. */
  pageIds: string[];
  ledgerRow: string | null;
  /** The payment's Share after the removal, when it changed. */
  share?: number;
}

// ---------- linking receipts saved without a bank row ----------

export interface WaitingReceipt {
  receiptId: string;
  date: string;
  store?: string;
  total: number;
  sharedBy?: number;
  currency?: string;
  note?: string;
  dateGuessed?: boolean;
  docKind?: string;
  docRef?: string;
  dueDate?: string;
  pageIds: string[];
  items: SaveItem[];
}

// ---------- one call: read, save, link (for iPhone Shortcuts and other scripts) ----------

export interface AutoResult {
  status: "linked" | "waiting" | "duplicate" | "empty";
  message: string;
  store?: string;
  date?: string;
  total?: number | null;
  sum?: number;
  items?: number;
  sharedBy?: number;
  share?: number;
  payment?: { id: string; date: string; name: string; amountEur: number };
  /** The saved receipt's id (DELETE /api/receipts/:id removes it again). */
  receiptId?: string;
  errors?: string[];
}

const eur = (n: number) => `${n.toFixed(2).replace(".", ",")} €`;

/**
 * Read a receipt and save it without any questions: linked to the one payment with the same
 * amount if there is exactly one, otherwise saved as waiting (linked after a later bank import).
 */
export interface AutoOptions {
  mediaType?: ImageType;
  date?: string;
  force?: boolean;
  today?: string;
  sharedBy?: number;
  /** Where the document came from (web, shortcut, email); kept with the items where the store can. */
  source?: string;
  /** Original file(s) saved in R2 under this key prefix. */
  fileKey?: string;
}

/** What autoReceipt needs from the store. */
export interface ReceiptPort {
  listTxns(from: string, to: string): Promise<Txn[]>;
  linkedItemIds(ledgerRow: string): Promise<string[]>;
  sameReceiptSaved(date: string, total: number, dateGuessed?: boolean): Promise<number>;
  saveReceipt(req: SaveRequest): Promise<{ conflict: number } | { created: number; errors: string[]; share?: number; receiptId: string }>;
  fetch?: typeof fetch;
}

/** autoReceipt on any store, from a receipt already read (or read here). */
export async function autoReceiptWith(port: ReceiptPort, ai: OpenAIOptions, input: ReceiptInput | { read: Receipt }, opts: AutoOptions = {}): Promise<AutoResult> {
  const receipt = typeof input === "object" && input && "read" in input ? (input as { read: Receipt }).read : await readReceipt(ai, input as ReceiptInput, opts.mediaType);
  if (!receipt.items.length && receipt.total != null)
    receipt.items = [{ item: receipt.summary || receipt.store || "Payment", original: "", price: receipt.total, discount: false, subCategory: "Other" }];
  if (!receipt.items.length) return { status: "empty", message: "No payment found in this. Try a sharper photo or check the text." };
  const dateGuessed = !opts.date && !receipt.date;
  let date = opts.date ?? receipt.date ?? opts.today ?? new Date().toISOString().slice(0, 10);
  const before = dateGuessed ? GUESSED_DAYS_BEFORE : 4;
  const sum = itemsSum(receipt.items);
  const total = receipt.total ?? sum;
  const money = (n: number) => (receipt.currency === "EUR" ? eur(n) : `${n.toFixed(2)} ${receipt.currency}`);
  const sharedBy = opts.sharedBy && opts.sharedBy > 1 ? opts.sharedBy : undefined;
  const base = { store: receipt.store, date, total: receipt.total, sum, items: receipt.items.length, sharedBy };
  const split = sharedBy ? ` Split ${sharedBy} ways: your share ${money(total * shareFor(sharedBy))}.` : "";
  const off = Math.abs(sum - total) > 0.01 ? ` Lines add up to ${money(sum)}, not ${money(total)}: check it in tally.` : "";

  if (!opts.force && (await port.sameReceiptSaved(date, total, dateGuessed)))
    return { ...base, status: "duplicate", message: `${receipt.store} ${money(total)} on ${date} is already saved. Send again with force to save it twice.` };

  const rows = await port.listTxns(addDays(date, -before), addDays(date, 4));
  const rate = await fxRate(receipt.currency, date, port.fetch);
  const match: MatchOptions = { currency: receipt.currency, rate, incoming: receipt.incoming, anyKind: receipt.kind === "transfer", daysBefore: before };
  const free: Candidate[] = [];
  const taken: Candidate[] = [];
  for (const c of findCandidates(rows, date, total, 50, match).filter((x) => x.exact))
    ((await port.linkedItemIds(c.id)).length ? taken : free).push(c);
  // The only payment that fits already has its items: this receipt was saved before (e.g. from the web page).
  if (!opts.force && !free.length && taken.length)
    return { ...base, status: "duplicate", payment: { id: taken[0].id, date: taken[0].date, name: taken[0].name, amountEur: taken[0].amountEur }, message: `${receipt.store} ${money(total)}: the payment on ${taken[0].date} already has its receipt items. Send again with force to save it anyway.` };
  const payment = free.length === 1 ? free[0] : null;

  const items = receipt.items.map((i) => ({ item: i.item, price: i.price, discount: i.discount, subCategory: i.subCategory }));
  if (payment && dateGuessed) date = payment.date; // the bank knows when it was paid
  const saved = await port.saveReceipt({ source: opts.source, fileKey: opts.fileKey, date, dateGuessed, ledgerRow: payment?.id ?? null, items, replace: false, store: receipt.store, total, sharedBy, currency: receipt.currency, eurTotal: payment ? Math.abs(payment.amountEur) : null, note: receipt.summary || undefined, rowName: rowNameFor(receipt) || undefined, docKind: receipt.kind, docRef: receipt.reference ?? undefined, dueDate: receipt.dueDate ?? undefined });
  if ("conflict" in saved) throw new Error("payment already has items"); // checked above, so only on a race
  const errors = saved.errors.length ? saved.errors : undefined;
  if (payment)
    return {
      ...base,
      status: "linked",
      receiptId: saved.receiptId,
      payment: { id: payment.id, date: payment.date, name: payment.name, amountEur: payment.amountEur },
      share: saved.share,
      errors,
      message: `${receipt.store}: ${saved.created} items, ${money(total)}${receipt.currency !== "EUR" ? ` (${eur(Math.abs(payment.amountEur))})` : ""}, linked to ${payment.name} on ${payment.date}.${split}${off}`,
    };
  const why = free.length > 1 ? `${free.length} payments of ${money(total)} fit` : "payment not imported yet";
  return { ...base, status: "waiting", receiptId: saved.receiptId, errors, message: `${receipt.store}: ${saved.created} items, ${money(total)}, saved (${why}; linked after the next bank import).${split}${off}` };
}

/** A made-up receipt for demo mode. */
export function demoReceipt(date: string): Receipt {
  return {
    kind: "receipt",
    summary: "Groceries",
    incoming: false,
    store: "K-Market (demo)",
    date,
    currency: "EUR",
    reference: null,
    dueDate: null,
    total: 23.47,
    items: [
      { item: "Oat milk 1 l", original: "KAURAJUOMA 1L", price: 1.89, discount: false, subCategory: "Dairy" },
      { item: "Rye bread", original: "RUISLEIPÄ 500G", price: 2.49, discount: false, subCategory: "Bakery" },
      { item: "Chicken fillet strips", original: "BROILERIN FILESUIKALE 400G", price: 5.99, discount: false, subCategory: "Meat & fish" },
      { item: "Bananas", original: "BANAANI 1,12KG", price: 2.12, discount: false, subCategory: "Fruit & veg" },
      { item: "Tomatoes", original: "TOMAATTI 0,6KG", price: 2.39, discount: false, subCategory: "Fruit & veg" },
      { item: "Coffee, ground", original: "KAHVI 500G", price: 6.99, discount: false, subCategory: "Drinks" },
      { item: "Discount on coffee", original: "PLUSSA-ETU -1,00", price: -1.0, discount: true, subCategory: "Drinks" },
      { item: "Dish soap", original: "ASTIANPESUAINE", price: 2.6, discount: false, subCategory: "Household" },
    ],
  };
}
