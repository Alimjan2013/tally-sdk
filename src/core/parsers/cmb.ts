/**
 * China Merchants Bank's account statement (招商银行交易流水), which the bank gives as a PDF. The app reads the PDF
 * and sends its words with where they stand (`pdfWords`), so the file and its password stay on your device.
 *
 * The bank's list overlaps what you paid by phone: a payment through Alipay or WeChat is a line here and on that
 * app's own bill. Those lines say who they went through (`paidWith`), and are left out unless you say otherwise.
 *
 * Every line has the balance after it, so nothing can be missing or misread: each line's amount must lead from one
 * balance to the next, or nothing is imported.
 */
import type { RawRow } from "../types";
import { REPAYMENT, WALLET_ACCOUNT } from "./wallets";

const MARK = "%PDF-WORDS";
export interface PdfWord {
  page: number;
  /** From the page's left and top edge, in points. */
  x: number;
  y: number;
  text: string;
}
/** A PDF's words as the text of a statement file: what the app sends, and `parseCmb` reads. */
export const pdfWords = (words: PdfWord[]) => [MARK, ...words.map((w) => [w.page, w.x.toFixed(1), w.y.toFixed(1), w.text.replace(/[\t\r\n]/g, " ")].join("\t"))].join("\n");

export function wordsOf(text: string): PdfWord[] {
  return text.split("\n").slice(1).flatMap((l) => {
    const [page, x, y, ...rest] = l.split("\t");
    return rest.length ? [{ page: Number(page), x: Number(x), y: Number(y), text: rest.join(" ") }] : [];
  });
}
export const plain = (words: PdfWord[]) => words.map((w) => w.text).join("").replace(/\s/g, "");
export const isCmb = (text: string) => text.startsWith(MARK) && plain(wordsOf(text)).includes("招商银行交易流水");

/** The days the statement says it covers. */
export function cmbPeriod(text: string): { from: string; to: string } | null {
  const m = /(\d{4}-\d{2}-\d{2})--(\d{4}-\d{2}-\d{2})/.exec(plain(wordsOf(text)));
  return m ? { from: m[1]!, to: m[2]! } : null;
}

const COLUMNS = ["记账日期", "货币", "交易金额", "联机余额", "交易摘要", "对手信息"] as const;
type Column = (typeof COLUMNS)[number];

/** Words on one line of the page, left to right. */
export function linesOf(words: PdfWord[]): PdfWord[][] {
  const out: PdfWord[][] = [];
  for (const w of [...words].sort((a, b) => a.y - b.y)) {
    const last = out.at(-1);
    if (last && w.y - last[0]!.y < 3) last.push(w);
    else out.push([w]);
  }
  return out.map((l) => l.sort((a, b) => a.x - b.x));
}

/** Where each column starts on this page, from the line with their names; null when it isn't that line. */
function columnsIn(line: PdfWord[]): { name: Column; x: number }[] | null {
  const starts = line.flatMap((w) => [...w.text].map((c) => ({ c, x: w.x }))).filter((s) => s.c.trim());
  const text = starts.map((s) => s.c).join("");
  const at = COLUMNS.map((name) => ({ name, i: text.indexOf(name) }));
  return at.every((c) => c.i >= 0) ? at.map((c) => ({ name: c.name, x: starts[c.i]!.x })) : null;
}

interface Line {
  date: string;
  currency: string;
  cents: number;
  balance: number;
  summary: string;
  other: string;
}

const no = (why: string) => new Error(`招商银行交易流水: ${why} Nothing was imported.`);
const cents = (s: string, what: string) => {
  const n = s.replace(/[,\s]/g, "");
  if (!/^-?\d+\.\d{2}$/.test(n)) throw no(`can't read the ${what} "${s}".`);
  return Math.round(Number(n) * 100);
};

function read(text: string): Line[] {
  const words = wordsOf(text);
  const out: Line[] = [];
  for (const page of new Set(words.map((w) => w.page))) {
    const lines = linesOf(words.filter((w) => w.page === page));
    const at = lines.findIndex((l) => columnsIn(l));
    if (at < 0) {
      if (lines.some((l) => /^\d{4}-\d{2}-\d{2}\D/.test(plain(l)) && /\.\d{2}/.test(plain(l)))) throw no(`page ${page} has lines but not the columns ${COLUMNS.join(", ")}.`);
      continue;
    }
    const columns = columnsIn(lines[at]!)!;
    const columnOf = (w: PdfWord) => columns.filter((c) => c.x <= w.x + 2).at(-1)?.name;
    const rows = lines.slice(at + 1).flatMap((l) => {
      const date = plain(l.filter((w) => columnOf(w) === "记账日期"));
      return /^\d{4}-\d{2}-\d{2}$/.test(date) ? [{ y: l[0]!.y, date, cells: new Map<Column, PdfWord[]>() }] : [];
    });
    // A long name takes more lines, above and below the one with the date: each word goes with the nearest date.
    const first = Math.min(...rows.map((r) => r.y));
    for (const w of lines.slice(at + 1).flat()) {
      // The columns' names again, in English.
      if (w.y < first && /^(date|currency|transaction|amount|balance|type|counter|party|\s)+$/i.test(w.text)) continue;
      const row = [...rows].sort((a, b) => Math.abs(a.y - w.y) - Math.abs(b.y - w.y))[0];
      const column = columnOf(w);
      // The page's own words below the last line (its number, a closing note) are no part of it.
      if (row && column && Math.abs(row.y - w.y) < 30) row.cells.set(column, [...(row.cells.get(column) ?? []), w]);
    }
    for (const r of rows) {
      const cell = (c: Column) => linesOf(r.cells.get(c) ?? []).map((l) => l.map((w) => w.text).join("").trim()).join("").trim();
      const currency = cell("货币");
      out.push({ date: r.date, currency: /人民币/.test(currency) ? "CNY" : currency, cents: cents(cell("交易金额"), "amount"), balance: cents(cell("联机余额"), "balance"), summary: cell("交易摘要"), other: cell("对手信息") });
    }
  }
  if (out.some((l) => !/^[A-Z]{3}$/.test(l.currency))) throw no("a line has no currency.");
  return out;
}

/** Oldest first, each balance following from the one before; throws when a line is missing or was read wrong. */
function chained(all: Line[]): Line[] {
  const out: Line[] = [];
  for (const currency of new Set(all.map((l) => l.currency))) {
    const list = all.filter((l) => l.currency === currency);
    const breaks = (lines: Line[]) => lines.findIndex((l, i) => i > 0 && lines[i - 1]!.balance + l.cents !== l.balance);
    const back = [...list].reverse();
    const up = breaks(list);
    if (up < 0) out.push(...list);
    else if (breaks(back) < 0) out.push(...back);
    else {
      const order = list[0]!.date <= list.at(-1)!.date ? list : back;
      const i = breaks(order);
      throw no(`the balance doesn't follow between ${order[i - 1]!.date} and ${order[i]!.date}, so lines are missing. Export the statement again with every transaction in it, without choosing a type or an amount.`);
    }
  }
  return out;
}

const VIA: [RegExp, string][] = [
  [/支付宝|余额宝|蚂蚁|alipay/i, "经支付宝"],
  [/财付通|微信|零钱|tenpay|wechat|weixin/i, "经微信"],
];
/** Paid through a wallet with a bill of its own: those lines come with that bill. */
export const viaWallet = (paidWith: string) => VIA.some(([, name]) => name === paidWith);

/**
 * Paying off a credit card, at this bank or another, or a loan. What was bought with it is counted where it was bought.
 * A shop's own credit (白条, 月付) is not here: its purchases are on no bill tally reads.
 */
const repays = (s: string) => !/白条|月付/.test(s) && (/信用卡中心/.test(s) || /(信用卡|掌上生活|银行|花呗|借呗|分付|微粒贷).*还款/.test(s));

export function parseCmb(text: string): RawRow[] {
  const shown = /账号[：:]([\d*xX]+)/.exec(plain(wordsOf(text)))?.[1] ?? "";
  // The number may be masked in the middle: a line is known by the digits before that, and shown with the last four.
  const account = /^\d*/.exec(shown)![0].slice(-4);
  const seen = new Map<string, number>();
  return chained(read(text)).map((l) => {
    const what = `${l.summary} ${l.other}`;
    const paidWith = VIA.find(([is]) => is.test(what))?.[1];
    // No line has a number of its own; the balance after it tells two alike apart.
    const key = `cmb|${account}|${l.date}|${l.currency}|${l.cents}|${l.balance}`;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    return {
      importId: n > 1 ? `${key}|${n}` : key,
      account: WALLET_ACCOUNT,
      date: l.date,
      // The other side's account number stands behind its name.
      name: l.other.replace(/[\s\d*]{8,}$/, "").trim() || l.summary || "招商银行",
      amount: l.cents / 100,
      currency: l.currency,
      fee: 0,
      bankType: repays(what) ? REPAYMENT : l.summary,
      ...(paidWith ? { paidWith } : {}),
      notes: [l.summary, `招商银行储蓄卡(${shown.slice(-4)})`].filter(Boolean).join(" · "),
    };
  });
}
