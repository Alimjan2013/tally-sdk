/**
 * Alipay and WeChat Pay bills ("用于个人对账"), as text: Alipay's CSV, and WeChat's sheet saved as CSV. Both start
 * with a page of notes; the columns are found by name, so their order and the notes can change.
 *
 * Both go into one account. A bill says of each payment which card or balance paid it, so topping up a wallet or
 * moving money to a fund is money staying in the same place: those lines ("不计收支", "/") are left out. Paying off a
 * card is kept as a move (REPAYMENT): what was bought counts once, on the day it was bought, and what you owe goes down.
 *
 * A bill tally can't read whole is refused, never half read: a missing column, a line without a date or an amount,
 * or a word for in and out it doesn't know throws and says which line.
 */
import { parseCsv } from "../csv";
import type { RawRow } from "../types";

export const WALLET_ACCOUNT = "China";
export const WALLET_CURRENCY = "CNY";
/** The bank type of money coming back for something bought, followed by the purchase's own type when the bill has it. */
export const REFUND = "退款";
/** The bank type of a bank line that pays off a credit card. */
export const REPAYMENT = "信用卡还款";

const HEAD = ["交易时间", "交易对方", "收/支"];
const ALIPAY = [...HEAD, "金额", "收/付款方式", "交易状态", "交易订单号"];
const WECHAT = [...HEAD, "交易类型", "金额(元)", "支付方式", "当前状态", "交易单号"];

type Line = Record<string, string>;

/** The table under the notes, with the full-width brackets some exports use made plain. */
function table(text: string): { header: string; body: string } | null {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const at = lines.findIndex((l) => HEAD.every((c) => l.includes(c)));
  if (at < 0) return null;
  const header = lines[at]!.replace(/（/g, "(").replace(/）/g, ")");
  return { header, body: lines.slice(at + 1).join("\n") };
}
const has = (text: string, columns: string[]) => {
  const t = table(text);
  const names = t ? t.header.split(",").map((c) => c.replace(/"/g, "").trim()) : [];
  return columns.every((c) => names.includes(c));
};
export const isAlipay = (text: string) => has(text, ALIPAY);
export const isWechat = (text: string) => has(text, WECHAT);

/** The days the bill says it covers, or null when it doesn't. */
export function walletPeriod(text: string): { from: string; to: string } | null {
  const day = (word: string) => new RegExp(`${word}[：:]\\s*\\[?(\\d{4}-\\d{2}-\\d{2})`).exec(text)?.[1];
  const [from, to] = [day("起始时间"), day("终止时间")];
  return from && to ? { from, to } : null;
}

const pad = (n: number | string) => String(n).padStart(2, "0");

/** "2026-01-05 12:30:00", "2026/1/5 12:30", or a spreadsheet's day number (46027.52). */
function moment(s: string): string | null {
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(s);
  if (m) return `${m[1]}-${pad(m[2]!)}-${pad(m[3]!)} ${pad(m[4] ?? 0)}:${m[5] ?? "00"}:${m[6] ?? "00"}`;
  if (!/^\d{5}(\.\d+)?$/.test(s)) return null;
  return new Date(Math.round((Number(s) - 25569) * 86_400) * 1000).toISOString().slice(0, 19).replace("T", " ");
}

/** One line: its cells by column, the moment, and the amount in whole cents. */
interface Read {
  cell: Line;
  at: string;
  cents: number;
}

function read(text: string, columns: string[], amountColumn: string, app: string): Read[] {
  if (!has(text, columns)) throw new Error(`This doesn't look like ${app}'s bill for personal reconciliation (用于个人对账): it needs the columns ${columns.join(", ")}.`);
  const t = table(text)!;
  return parseCsv(`${t.header}\n${t.body}`).flatMap((l, i) => {
    // The closing rule some exports end with.
    if (Object.values(l).filter(Boolean).length <= 1 && !moment(l["交易时间"]!)) return [];
    const at = moment(l["交易时间"]!);
    const amount = l[amountColumn]!.replace(/[¥￥,\s]/g, "");
    const what = `${app} bill, line ${i + 1} under the header`;
    if (!at) throw new Error(`${what}: can't read the date "${l["交易时间"]}". Nothing was imported.`);
    if (!/^\d+(\.\d+)?$/.test(amount)) throw new Error(`${what}: can't read the amount "${l[amountColumn]}". Nothing was imported.`);
    return [{ cell: l, at, cents: Math.round(Number(amount) * 100) }];
  });
}

/** An order number, which is how a line is known again. A spreadsheet that rounded it ("4.2E+27") would mix lines up. */
function orderId(s: string, app: string): string {
  const id = s.replace(/[\s`']/g, "");
  if (!id || /^[\d.]+E\+?\d+$/i.test(id)) throw new Error(`${app} bill: an order number can't be read ("${s}"). Use the file as ${app} sent it, not one saved again in a spreadsheet.`);
  return id;
}

const named = (...parts: (string | undefined)[]) => parts.map((p) => (p ?? "").trim()).filter((p) => p && p !== "/");
const unknown = (app: string, word: string) => new Error(`${app} bill: "${word}" in 收/支 is new to tally, so it can't tell money in from money out. Nothing was imported.`);

const line = (app: string, id: string, l: { at: string; cents: number }, sign: 1 | -1, name: string, notes: string[], bankType: string, paidWith: string, item?: string): RawRow => ({
  importId: id,
  account: WALLET_ACCOUNT,
  date: l.at.slice(0, 10),
  name,
  amount: (sign * l.cents) / 100,
  currency: WALLET_CURRENCY,
  fee: 0,
  bankType,
  paidWith,
  ...(item ? { item } : {}),
  notes: named(...notes, app, paidWith).join(" · "),
});

/** What was bought, short and without the numbers in it (an order, a phone). Between people that column is a message, so theirs is left out. */
const itemOf = (what: string | undefined, bankType: string): string | undefined => {
  if (/转账|红包|亲友|收款|付款/.test(`${bankType} ${what}`)) return undefined;
  const text = named(what)[0]?.replace(/[A-Za-z]*\d[\dA-Za-z_-]{4,}/g, "").replace(/\s+/g, " ").trim().slice(0, 60);
  return text || undefined;
};

/**
 * Paying off a card or the app's own credit. What was bought with it is on these bills already, on the day it was
 * bought, so this is a move, also where the bill calls it money out. Its fees and interest are spent.
 * Another shop's credit (白条, 月付) is not here: what that bought is on neither bill, so paying it back is all there is to see.
 */
const repays = (l: Read, ...columns: string[]) => {
  const text = columns.map((c) => l.cell[c] ?? "").join(" ");
  return text.includes("还款") && /信用卡|花呗|借呗|分付|微粒贷/.test(text) && !/手续费|利息|服务费|违约金/.test(text);
};

/** "招商银行信用卡(1234)&红包": the card or balance, without the discounts beside it. */
const payer = (s: string | undefined) => named(...(s ?? "").split("&"))[0] ?? "";

export function parseAlipay(text: string): RawRow[] {
  const lines = read(text, ALIPAY, "金额", "支付宝").map((l) => ({ ...l, id: orderId(l.cell["交易订单号"]!, "支付宝"), way: l.cell["收/支"]!, state: l.cell["交易状态"]! }));
  const refunds = lines.filter((l) => l.state === "退款成功");
  // A refund's order number is the purchase's with something behind it; the shop's own number is the same on both.
  const shopId = (l: Read) => named(l.cell["商家订单号"])[0];
  const isOf = (r: (typeof lines)[number], p: (typeof lines)[number]) => r.id !== p.id && (r.id.startsWith(p.id) || (!!shopId(p) && shopId(r) === shopId(p) && r.cell["交易对方"] === p.cell["交易对方"]));
  const out: RawRow[] = [];
  for (const l of lines) {
    const name = named(l.cell["交易对方"], l.cell["商品说明"])[0] ?? "支付宝";
    const type = l.cell["交易分类"] ?? "";
    const add = (sign: 1 | -1, bankType = type, from = l) =>
      out.push(line("支付宝", `alipay|${l.id}|${sign < 0 ? "out" : "in"}`, l, sign, name, named(l.cell["商品说明"], l.cell["备注"]).filter((x) => x !== name), bankType, payer(from.cell["收/付款方式"]) || payer(l.cell["收/付款方式"]), itemOf(l.cell["商品说明"], type)));
    if (l.state === "退款成功") {
      const bought = lines.find((p) => p.state !== "退款成功" && isOf(l, p));
      add(1, named(REFUND, bought?.cell["交易分类"]).join("·"), bought);
    } else if (l.way === "支出") {
      if (!/关闭|失败|撤销|等待付款/.test(l.state)) add(-1, repays(l, "交易分类", "交易对方", "商品说明") ? REPAYMENT : type);
    } else if (l.way === "收入") {
      if (!/关闭|失败|撤销/.test(l.state)) add(1);
    } else if (/^(不计收支|其他|\/)?$/.test(l.way)) {
      if (repays(l, "交易分类", "交易对方", "商品说明")) {
        if (!/关闭|失败|撤销|等待付款/.test(l.state)) add(-1, REPAYMENT);
        continue;
      }
      // Bought and given back in full: Alipay takes the purchase out of its sums but still lists the refund.
      if (/关闭/.test(l.state) && refunds.some((r) => isOf(r, l))) add(-1);
    } else throw unknown("支付宝", l.way);
  }
  return out;
}

export function parseWechat(text: string): RawRow[] {
  const lines = read(text, WECHAT, "金额(元)", "微信").map((l) => ({ ...l, id: orderId(l.cell["交易单号"]!, "微信"), way: l.cell["收/支"]!, type: l.cell["交易类型"]! }));
  const isRefund = (l: (typeof lines)[number]) => l.way === "收入" && l.type.includes(REFUND);
  const out: RawRow[] = [];
  for (const l of lines) {
    const name = named(l.cell["交易对方"], l.cell["商品"], l.type)[0] ?? "微信";
    const notes = named(l.cell["商品"], l.cell["备注"]).filter((x) => x !== name);
    if (l.way === "支出") {
      // Money the other person never took comes back; not every bill lists that as a line of its own.
      if (/退还/.test(l.cell["当前状态"]!) && !lines.some((r) => isRefund(r) && r.cents === l.cents && r.at >= l.at)) continue;
      out.push(line("微信", `wechat|${l.id}|out`, l, -1, name, notes, repays(l, "交易类型", "交易对方", "商品") ? REPAYMENT : l.type, payer(l.cell["支付方式"]), itemOf(l.cell["商品"], l.type)));
    } else if (l.way === "收入") {
      // A refund keeps its purchase's number, and a purchase can be refunded in parts: the moment tells them apart.
      const bought = isRefund(l) ? lines.find((p) => p.way === "支出" && p.id === l.id) : undefined;
      out.push(line("微信", isRefund(l) ? `wechat|${l.id}|in|${l.at}` : `wechat|${l.id}|in`, l, 1, name, notes, isRefund(l) ? named(REFUND, bought?.type).join("·") : l.type, payer(bought?.cell["支付方式"]) || payer(l.cell["支付方式"])));
    } else if (!/^(\/|中性交易|不计收支)?$/.test(l.way)) throw unknown("微信", l.way);
    else if (repays(l, "交易类型", "交易对方", "商品") && !/关闭|失败|撤销|退还/.test(l.cell["当前状态"]!)) out.push(line("微信", `wechat|${l.id}|out`, l, -1, name, notes, REPAYMENT, payer(l.cell["支付方式"])));
  }
  return out;
}

/**
 * Cards from outside China on a bill: that bank's own lines are probably in tally already. A bank in China has Visa
 * cards too, and is named on the bill. Only a first answer for the import page, where you see it and can change it.
 */
export const seemsForeignCard = (paidWith: string) => !/银行|信用社/.test(paidWith) && /visa|master ?card|万事达|jcb|amex|american express|运通|diners|大来|discover|revolut|wise/i.test(paidWith);
