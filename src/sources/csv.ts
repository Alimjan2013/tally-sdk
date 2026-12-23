/**
 * Any bank's CSV export: you say which columns hold the date, the amount and the text, and which account the
 * file is. Nothing here knows a bank. (The ready-made Revolut, Wise and S-Pankki readers are presets in
 * statements.ts; they read the same kind of rows.)
 */
import { csvHeader, parseCsv, sniffDelimiter } from "../core/csv";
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
  /** The currency of every line when the file has no currency column (default: your home currency). */
  currencyCode?: string;
  /** How dates are written: "ymd" 2026-11-03 (default), "dmy" 03.11.2026 or 03/11/2026, "mdy" 11/03/2026. */
  dateOrder?: "ymd" | "dmy" | "mdy";
  /** The decimal mark: "." (default) or "," as in 1.234,56. */
  decimal?: "." | ",";
  /** What separates columns: ",", ";" or tab. Left out, it is read from the header line. */
  delimiter?: "," | ";" | "\t";
  /**
   * Called for each line whose date or amount can't be read; the line is then left out. Without it `csv` throws,
   * so no payment goes missing quietly. `row` counts the lines with text under the header, from 1.
   */
  onUnread?: (line: UnreadLine) => void;
}

/** A line of the file `csv` couldn't read, and why. */
export interface UnreadLine {
  row: number;
  problem: string;
}

/** "1,234.50", "-12,50", "−4.50" (a typographic minus), "(4.50)" and "4.50-" (both negative), "€ 4.50", "4.50 EUR". */
const toNumber = (s: string | undefined, decimal: "." | ","): number => {
  if (!s || !/\d/.test(s)) return NaN; // "n/a" is no amount, not 0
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
 * The file's lines as bank rows. A line without a readable date or amount throws
 * (or goes to `onUnread`). Each line gets an
 * import id from what it says, so importing the same file twice adds nothing; two identical lines in one
 * file stay two.
 */
const OPTIONS = new Set(["account", "date", "amount", "amountOut", "text", "notes", "currency", "currencyCode", "dateOrder", "decimal", "delimiter", "onUnread"]);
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
  const unread: UnreadLine[] = [];
  for (const [i, r] of records.entries()) {
    const date = toDate(r[cols.date], cols.dateOrder ?? "ymd");
    const inn = toNumber(r[cols.amount], decimal);
    const outAmount = cols.amountOut ? toNumber(r[cols.amountOut], decimal) : NaN;
    const amount = Number.isFinite(inn) && inn !== 0 ? inn : Number.isFinite(outAmount) ? -Math.abs(outAmount) : inn;
    if (!date || !Number.isFinite(amount)) {
      const problem = date
        ? `amount "${r[cols.amount] ?? ""}" is not a number (decimal: "${decimal}")`
        : `date "${r[cols.date] ?? ""}" is not a date (dateOrder: "${cols.dateOrder ?? "ymd"}")`;
      unread.push({ row: i + 1, problem });
      continue;
    }
    const currency = ((cols.currency && r[cols.currency]) || cols.currencyCode || "").toUpperCase(); // "": your home currency
    const name = r[cols.text] ?? "";
    const base = ["csv", cols.account, date, amount.toFixed(2), currency, name].join("|");
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    const notes = cols.notes ? r[cols.notes]?.trim() || undefined : undefined;
    out.push({ importId: n === 1 ? base : `${base}|${n}`, account: cols.account, date, name, amount, currency, fee: 0, bankType: "", ...(notes ? { notes } : {}) });
  }
  if (cols.onUnread) unread.forEach(cols.onUnread);
  else if (unread.length)
    throw new Error(
      `csv: can't read ${unread.length} of ${records.length} lines. ${unread.slice(0, 3).map((u) => `Line ${u.row}: ${u.problem}`).join("; ")}${unread.length > 3 ? "; …" : ""}. Check dateOrder and decimal, or pass onUnread to leave them out.`,
    );
  return out;
}

/** What a file looks like, to fill in a form that asks which column is which. */
export interface ColumnGuess {
  /** The columns in the header, in the file's order. */
  columns: string[];
  /** A first guess, for `csv(text, { ...guess, account })`. A column that wasn't recognised is "". */
  guess: Omit<CsvColumns, "account" | "onUnread">;
  /** What a person should check: a needed column that wasn't recognised, an amount that is never negative (money out would count
   * as money in), or dates that read both ways (03/04/2026). */
  unsure: ("date" | "amount" | "text" | "dateOrder")[];
}

// The words banks use, most telling first (English, German, Finnish, Swedish, French, Spanish, Dutch).
const WORDS = {
  date: [/book|posting|posted|transaction date|buchung|kirjaus|bokf/i, /date|datum|päivä|pvm|fecha/i],
  amount: [/amount|betrag|summa|määrä|belopp|montant|importe|bedrag/i, /^(credit|money in|paid in|deposit)/i],
  in: [/^(credit|money in|paid in|deposit)/i],
  out: [/^(debit|money out|paid out|withdrawal)/i],
  text: [/counterparty|merchant|payee|saaja|empfänger|mottagare|beneficiary/i, /description|text|name|details|libell|concepto|omschrijving|selitys/i],
  notes: [/message|reference|memo|note|viesti|verwendungszweck|meddelande/i],
  currency: [/^(currency|währung|waehrung|valuutta|valuta|devise|divisa|moneda)/i],
};

/** Reads the header and the lines of any bank's CSV and guesses which column is which, how dates are written and the decimal mark. */
export function guessColumns(text: string): ColumnGuess {
  const delimiter = sniffDelimiter(text);
  const columns = csvHeader(text, delimiter);
  const records = parseCsv(text, delimiter);
  const taken = new Set<string>();
  const find = (words: RegExp[]) => {
    for (const w of words) {
      const hit = columns.find((c) => c && !taken.has(c) && w.test(c));
      if (hit) return taken.add(hit), hit;
    }
    return "";
  };
  const values = (col: string) => (col ? records.map((r) => r[col] ?? "").filter((v) => /\d/.test(v)) : []);
  const date = find(WORDS.date);
  // "Credit" and "Debit" together split money in and out; an amount column beside them is not needed.
  const out = columns.some((c) => WORDS.in[0]!.test(c)) ? find(WORDS.out) : "";
  const amount = out ? find(WORDS.in) : find(WORDS.amount);
  const currency = find(WORDS.currency);
  const label = find(WORDS.text);
  const notes = find(WORDS.notes);

  const parts = values(date).map((v) => v.trim().split(/\D+/).filter(Boolean));
  const some = (i: number, test: (n: string) => boolean) => parts.some((p) => p.length >= 3 && test(p[i]!));
  const ymd = some(0, (n) => n.length === 4);
  // Dates with dots start with the day wherever they are written.
  const dayFirst = some(0, (n) => Number(n) > 12) || values(date).some((v) => /^\d{1,2}\.\d{1,2}\./.test(v.trim()));
  const monthFirst = !dayFirst && some(1, (n) => Number(n) > 12);
  const marks = [...values(amount), ...values(out)].map((v) => /([.,])\d{1,2}(?!\d)[^\d.,]*$/.exec(v)?.[1]).filter(Boolean);

  const guess = {
    date, amount, text: label,
    ...(out ? { amountOut: out } : {}),
    ...(notes ? { notes } : {}),
    ...(currency ? { currency } : {}),
    dateOrder: ymd ? ("ymd" as const) : monthFirst ? ("mdy" as const) : ("dmy" as const),
    decimal: marks.filter((m) => m === ",").length > marks.length / 2 ? ("," as const) : ("." as const),
    delimiter,
  };
  // One amount column without a single minus: money out may be told by a word in another column.
  const unsigned = !out && values(amount).length > 0 && !values(amount).some((v) => /[-−–(]/.test(v));
  const missing = (["date", "amount", "text"] as const).filter((k) => !guess[k] || (k === "amount" && unsigned));
  return { columns, guess, unsure: [...missing, ...(date && parts.length && !ymd && !dayFirst && !monthFirst ? (["dateOrder"] as const) : [])] };
}
