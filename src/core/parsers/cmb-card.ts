/**
 * China Merchants Bank's credit card bill (招商银行信用卡对账单), a PDF for each month, read like its account statement
 * (parsers/cmb.ts). One bill has all your cards of the bank, each line with its card's last four digits.
 *
 * What was bought counts on the day it was bought, so of a bill's lines
 *  - a purchase is money out, and one given back money in;
 *  - paying the card off is left out: it is money staying in the same place;
 *  - an instalment's own part (本金) is left out too, as it pays for something bought before. Where a shop's purchase was
 *    split when it was made (消费分期), the bill has no line for it: the first instalment stands for the whole of it;
 *  - interest and fees are spent, as one line for each bill;
 *  - what the card gives back for using it (cashback, under 其他) comes off what it costs;
 *  - a line it can't tell is kept as one to ask about.
 *
 * The bill's own sums must agree: its lines have to lead from the last bill's amount to this one's, or nothing is imported.
 */
import type { LeftOut } from "../../spec/source";
import type { RawRow } from "../types";
import { linesOf, plain, wordsOf, type PdfWord } from "./cmb";
import { REFUND, WALLET_ACCOUNT, WALLET_CURRENCY } from "./wallets";

/** The bank types of its lines, beside REFUND. */
export const CARD_PURCHASE = "信用卡消费";
export const CARD_PLAN = "信用卡消费分期";
export const CARD_FEES = "信用卡利息和手续费";
/** Cashback and other rewards for using the card. */
export const CARD_BACK = "信用卡返现";
/** A line under a heading, or of a wording, tally doesn't know. */
export const CARD_OTHER = "信用卡其他";
export const CARD_ID = "cmbcard|";

const no = (why: string) => new Error(`招商银行信用卡对账单: ${why} Nothing was imported.`);
export const isCmbCard = (text: string) => text.startsWith("%PDF-WORDS") && plain(wordsOf(text)).includes("招商银行信用卡对账单");

const day = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);
/** The day the bill was made. The day to pay by is the only other whole date on it, and comes later. */
function madeOn(text: string): string {
  const dates = [...plain(wordsOf(text)).matchAll(/(20\d{2})年(\d{2})月(\d{2})日/g)].map((m) => `${m[1]}-${m[2]}-${m[3]}`).sort();
  if (!dates[0]) throw no("can't find the day it was made (账单日).");
  return dates[0];
}
/** A bill runs from the day after the last one, a month before. */
export function cmbCardPeriod(text: string): { from: string; to: string } {
  const to = madeOn(text);
  const [y, m, d] = to.split("-").map(Number) as [number, number, number];
  const lastDay = new Date(Date.UTC(y, m - 1, 0)).getUTCDate();
  return { from: day(y, m - 2, Math.min(d, lastDay) + 1), to };
}

type Section = "paid" | "plans" | "bought" | "back" | "fees" | "other";
const SECTIONS: [RegExp, Section][] = [
  [/^还款$/, "paid"],
  [/分期|贷/, "plans"],
  [/退款|退货/, "back"],
  [/利息|费用|年费|手续费/, "fees"],
  [/^(消费|取现|预借现金)$/, "bought"],
];
interface Line {
  section: Section;
  /** As printed, without a year: "04/30". */
  bought: string | null;
  posted: string;
  what: string;
  cents: number;
  card: string;
}
const cents = (s: string) => Math.round(Number(s.replace(/,/g, "")) * 100);
const LINE = /^(?:(\d{2}\/\d{2})\s*)?(\d{2}\/\d{2})\s+(.+?)\s+(-?[\d,]+\.\d{2})\s+(\d{4})\s+-?[\d,]+\.\d{2}\s*(?:[(（]\s*\w+\s*[)）])?$/;
const SUMS = ["本期应还金额", "上期账单金额", "上期还款金额", "本期账单金额", "本期调整金额", "循环利息"];

/** The bill's lines, and its six sums in the order they are printed. */
function read(text: string): { lines: Line[]; sums: number[] } {
  const words = wordsOf(text);
  const all = [...new Set(words.map((w) => w.page))].flatMap((page) => linesOf(words.filter((w) => w.page === page && w.text.trim())));
  const said = (l: PdfWord[]) => l.map((w) => w.text.trim()).join(" ");
  const head = all.findIndex((l) => ["交易日", "记账日", "交易摘要", "人民币金额", "卡号末四位"].every((c) => plain(l).includes(c)));
  if (head < 0) throw no("can't find the columns 交易日, 记账日, 交易摘要, 人民币金额, 卡号末四位.");
  const end = all.findIndex((l) => SUMS.every((s) => plain(l).includes(s)));
  const amounts = all.slice(end + 1).map((l) => [...said(l).matchAll(/(-?)\s*[¥￥]\s*(-?[\d,]+\.\d{2})/g)].map((m) => cents(m[1]! + m[2]!))).find((a) => a.length);
  if (end < head || amounts?.length !== SUMS.length) throw no(`can't find its sums (${SUMS.join(", ")}).`);
  const left = all[head]![0]!.x;
  const lines: Line[] = [];
  let section: Section | null = null;
  for (const l of all.slice(head + 1, end)) {
    const s = said(l);
    const m = LINE.exec(s);
    if (m) {
      if (!section) throw no(`"${s}" is under no heading.`);
      lines.push({ section, bought: m[1] ?? null, posted: m[2]!, what: m[3]!, cents: cents(m[4]!), card: m[5]! });
    } else if (/美元账户|USD A\/C/.test(s)) throw no("it has a dollar account, which tally can't read yet.");
    else if (/\d{2}\/\d{2}\s/.test(s) || /\d\.\d{2}\s+\d{4}\s/.test(s)) throw no(`can't read the line "${s}".`);
    // A heading stands alone at the left. The columns' names again and the page's own words are no part of the table.
    else if (Math.abs(l[0]!.x - left) < 12 && /^[\u4e00-\u9fff（）()、/ ]{2,12}$/.test(s) && !/交易日|招商银行|人民币账户/.test(s)) {
      const name = plain(l);
      // Under a heading that says nothing (其他), or a new one, a line's own words say what it is. The sums still have to agree.
      section = SECTIONS.find(([is]) => is.test(name))?.[1] ?? "other";
    }
  }
  return { lines, sums: amounts };
}

const yuan = (c: number) => (c / 100).toFixed(2);
/** Who was paid, without the service it went through. */
const shop = (what: string) => what.replace(/^(财付通|支付宝|微信支付|银联在线|云闪付|网联)\s*[-－—]\s*/, "").trim() || what;

/** `paid`: paying the card off. `part`: an instalment of something bought before. `plan`: a purchase's first instalment. */
type Sort = "paid" | "part" | "plan" | "fee" | "reward" | "bought" | "back" | "ask";
const PLAN = /^(.*?)\s*本金\s*第\s*(\d+)\s*\/\s*(\d+)\s*期/;
const SPLIT = /^消费分期\s*[-－—]\s*(.+)$/;
function sortOf({ section, what, cents }: Line): Sort {
  if (section === "paid") return "paid";
  if (section === "fees") return "fee";
  if (section === "plans") {
    if (/利息|手续费/.test(what)) return "fee";
    const plan = PLAN.exec(what);
    // What was bought before and then split comes off the bill to come back in parts: no money moves.
    if (!plan) return cents < 0 ? "part" : "ask";
    return plan[2] === "1" && SPLIT.test(plan[1]!) ? "plan" : "part";
  }
  if (section === "other") {
    if (cents < 0 && /还款/.test(what)) return "paid";
    if (/利息|年费|手续费|服务费|违约金|滞纳金/.test(what)) return "fee";
    if (cents < 0 && /cash\s*back|rebate|reward|返现|返还|奖励|立减/i.test(what)) return "reward";
    return "ask";
  }
  return cents < 0 ? "back" : "bought";
}

/** What a bill has that is no new spending, so that few lines from a long bill don't look like a mistake. */
export function cmbCardLeftOut(text: string): LeftOut {
  const sum = (sort: Sort) => {
    const of = read(text).lines.filter((l) => sortOf(l) === sort);
    return { lines: of.length, amount: Math.abs(of.reduce((s, l) => s + l.cents, 0)) / 100 };
  };
  return { repaid: sum("paid"), instalments: sum("part") };
}

export function parseCmbCard(text: string): RawRow[] {
  const made = madeOn(text);
  const { lines, sums } = read(text);
  const [due, before, paid, charges, adjusted, interest] = sums as [number, number, number, number, number, number];
  if (due !== before - paid + charges - adjusted + interest) throw no("its own sums don't add up as read.");
  const listed = lines.reduce((s, l) => s + l.cents, 0);
  // The interest on what you didn't pay in time (循环利息) may stand only in the sums.
  const unlisted = due - before - listed;
  if (unlisted && unlisted !== interest) throw no(`its lines come to ${yuan(listed)}, but its sums say ${yuan(due - before)}, so a line is missing or was read wrong.`);

  /** The last such day up to `until`: the bill gives no year, and a plan can be older than a year only by its count. */
  const dated = (monthDay: string, until: string) => {
    const [m, d] = monthDay.split("/");
    const y = Number(until.slice(0, 4));
    return `${`${m}-${d}` <= until.slice(5) ? y : y - 1}-${m}-${d}`;
  };
  const seen = new Map<string, number>();
  const out: RawRow[] = [];
  const row = (id: string, date: string, name: string, amount: number, bankType: string, notes: string[]) => {
    const n = (seen.get(id) ?? 0) + 1;
    seen.set(id, n);
    out.push({ importId: n > 1 ? `${id}|${n}` : id, account: WALLET_ACCOUNT, date, name, amount: amount / 100, currency: WALLET_CURRENCY, fee: 0, bankType, notes: notes.join(" · ") });
  };
  let fees = unlisted;
  for (const l of lines) {
    const posted = dated(l.posted, made);
    const date = l.bought ? dated(l.bought, posted) : posted;
    const card = `招商银行信用卡(${l.card})`;
    const id = `${CARD_ID}${l.card}|${date}|${posted}|${-l.cents}`;
    const sort = sortOf(l);
    if (sort === "paid" || sort === "part") continue;
    if (sort === "fee") fees += l.cents;
    else if (sort === "plan") {
      const [, what, , months] = PLAN.exec(l.what)!;
      row(id, date, shop(SPLIT.exec(what!)![1]!), -l.cents * Number(months), CARD_PLAN, [`${months}期`, card]);
    } else row(id, date, shop(l.what), -l.cents, { back: REFUND, bought: CARD_PURCHASE, reward: CARD_BACK, ask: CARD_OTHER }[sort], [l.what, card]);
  }
  if (fees) row(`${CARD_ID}${made}|fees`, made, CARD_FEES, -fees, CARD_FEES, [`招商银行 ${made.slice(0, 7)}`]);
  return out;
}
