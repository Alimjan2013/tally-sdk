/**
 * Any bank's CSV export: you say which columns hold the date, the amount and the text, and which account the
 * file is. Nothing here knows a bank. (The ready-made Revolut, Wise and S-Pankki readers are presets in
 * statements.ts; they read the same kind of rows.)
 */
import { parseCsv, sniffDelimiter } from "../core/csv";
import type { RawRow } from "../core/types";

export interface CsvColumns {
  /** The account these lines belong to (a name you told tally). */
  account: string;
  /** Column names in the file's header. */
  date: string;
  /** Money in is positive, money out negative. For a file with two columns, give `amountOut` too. */
  amount: string;
  /** A column of money out as positive numbers, when the file splits in and out. */
  amountOut?: string;
  /** The description, merchant or counterparty. */
  text: string;
  /** A second text column (a message or reference), kept as the line's notes; rules see it as `notesIncludes`. */
  notes?: string;
  /** A currency column, or leave it out and give `currencyCode`. */
  currency?: string;
  /** The currency of every line when the file has no currency column (default EUR). */
  currencyCode?: string;
  /** How dates are written: "ymd" 2026-11-03 (default), "dmy" 03.11.2026 or 03/11/2026, "mdy" 11/03/2026. */
  dateOrder?: "ymd" | "dmy" | "mdy";
  /** The decimal mark: "." (default) or "," as in 1.234,56. */
  decimal?: "." | ",";
  /** What separates columns: ",", ";" or tab. Left out, it is read from the header line. */
  delimiter?: "," | ";" | "\t";
}

/** "1,234.50", "-12,50", "−4.50" (a typographic minus), "(4.50)" and "4.50-" (both negative), "€ 4.50", "4.50 EUR". */
const toNumber = (s: string | undefined, decimal: "." | ","): number => {
  if (!s) return NaN;
  let t = s.replace(/[\s'\u00a0\u202f]/g, "").replace(/[\u2212\u2013]/g, "-").replace(/^([+-]?)[^\d+().,-]+/, "$1").replace(/[^\d().,-]+$/, "");
  let sign = 1;
  if (/^\(.*\)$/.test(t)) [sign, t] = [-1, t.slice(1, -1)];
  if (/^[^-].*-$/.test(t)) [sign, t] = [-1, t.slice(0, -1)];
  return sign * Number(decimal === "," ? t.replace(/\./g, "").replace(",", ".") : t.replace(/,/g, ""));
};

function toDate(s: string | undefined, order: "ymd" | "dmy" | "mdy"): string | null {
  const parts = (s ?? "").trim().split(/[^\d]+/).filter(Boolean);
  if (parts.length < 3) return null;
  const [a, b, c] = parts as [string, string, string];
  const [y, m, d] = order === "ymd" ? [a, b, c] : order === "dmy" ? [c, b, a] : [c, a, b];
  const year = y.length === 2 ? `20${y}` : y;
  const iso = `${year.padStart(4, "0")}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  return /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(iso) ? iso : null;
}

/**
 * The file's lines as bank rows. A line without a readable date or amount is left out. Each line gets an
 * import id from what it says, so importing the same file twice adds nothing; two identical lines in one
 * file stay two.
 */
const OPTIONS = new Set(["account", "date", "amount", "amountOut", "text", "notes", "currency", "currencyCode", "dateOrder", "decimal", "delimiter"]);
const COLUMNS = ["date", "amount", "amountOut", "text", "notes", "currency"] as const;

export function csv(text: string, cols: CsvColumns): RawRow[] {
  const unknown = Object.keys(cols).filter((k) => !OPTIONS.has(k));
  if (unknown.length) throw new Error(`csv: unknown option ${unknown.map((k) => `"${k}"`).join(", ")}. Options: ${[...OPTIONS].join(", ")}.`);
  if (!cols.account) throw new Error("csv: say which account the file is (account: \"...\").");
  const decimal = cols.decimal ?? ".";
  const seen = new Map<string, number>();
  const out: RawRow[] = [];
  const records = parseCsv(text, cols.delimiter ?? sniffDelimiter(text));
  // A misspelt column name would silently skip every line: say so instead.
  if (records.length) {
    const header = Object.keys(records[0]!);
    const missing = COLUMNS.filter((k) => cols[k] && !header.includes(cols[k]!));
    if (missing.length) throw new Error(`csv: no column ${missing.map((k) => `"${cols[k]}" (${k})`).join(", ")} in the header. The file has: ${header.join(", ")}.`);
  }
  for (const r of records) {
    const date = toDate(r[cols.date], cols.dateOrder ?? "ymd");
    const inn = toNumber(r[cols.amount], decimal);
    const outAmount = cols.amountOut ? toNumber(r[cols.amountOut], decimal) : NaN;
    const amount = Number.isFinite(inn) && inn !== 0 ? inn : Number.isFinite(outAmount) ? -Math.abs(outAmount) : inn;
    if (!date || !Number.isFinite(amount)) continue;
    const currency = ((cols.currency && r[cols.currency]) || cols.currencyCode || "EUR").toUpperCase();
    const name = r[cols.text] ?? "";
    const base = ["csv", cols.account, date, amount.toFixed(2), currency, name].join("|");
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    const notes = cols.notes ? r[cols.notes]?.trim() || undefined : undefined;
    out.push({ importId: n === 1 ? base : `${base}|${n}`, account: cols.account, date, name, amount, currency, amountEur: currency === "EUR" ? amount : null, fee: 0, bankType: "", ...(notes ? { notes } : {}) });
  }
  return out;
}
