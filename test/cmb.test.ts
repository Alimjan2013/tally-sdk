import { describe, expect, it } from "vitest";
import { cmbPeriod, isCmb, parseCmb, pdfWords, type PdfWord } from "../src/core/parsers/cmb";
import { detectSource } from "../src/sources";

type Row = [date: string, amount: string, balance: string, summary: string, other: string[]];
const X = [36, 98.7, 156.2, 234.6, 307.8, 417.6];
/** The statement's pages as a PDF reader gives them, with made-up lines; a long name is on more lines, around the others. */
const statement = (pages: Row[][], head = true) => {
  const words: PdfWord[] = head ? [{ page: 1, x: 250, y: 40, text: "招商银行" }, { page: 1, x: 300, y: 40, text: "交易流水" }, { page: 1, x: 240, y: 70, text: "2026-01-01 -- 2026-03-31" }, { page: 1, x: 300, y: 100, text: "账号：6200000000001234" }] : [];
  pages.forEach((rows, i) => {
    const [page, top] = [i + 1, i ? 42 : 200];
    ["记账日期", "货币", "交易金额", "联机余额", "交易摘要", "对手信息"].forEach((text, c) => words.push({ page, x: X[c]!, y: top, text }));
    ["Date", "Currency", "Transaction Amount", "Balance", "Transaction Type", "Counter Party"].forEach((text, c) => words.push({ page, x: X[c]!, y: top + 22, text }));
    rows.forEach(([date, amount, balance, summary, other], r) => {
      const y = top + 45 + r * 25.5;
      [date, "CNY", amount, balance, summary].forEach((text, c) => words.push({ page, x: X[c]!, y, text }));
      other.forEach((text, n) => words.push({ page, x: X[5]!, y: y + (n - (other.length - 1) / 2) * 9.8, text }));
    });
    words.push({ page, x: 560, y: 800, text: `${page}/${pages.length}` });
  });
  return pdfWords(words);
};
const ROWS: Row[] = [
  ["2026-01-05", "1,000.00", "1,200.50", "汇入汇款", ["Robin Example"]],
  ["2026-01-06", "-78.00", "1,122.50", "快捷支付", ["财付通-小面馆"]],
  ["2026-01-06", "-20.00", "1,102.50", "快捷支付", ["支付宝（中国）网络技术有限", "公司 2088000000000001"]],
  ["2026-01-20", "-300.00", "802.50", "信用卡自动还款", ["招商银行信用卡中心"]],
  ["2026-02-01", "-98.50", "704.00", "转账", ["某某物业管理有限公司南京市", "分公司 6217000000000000001"]],
];

describe("China Merchants Bank's statement", () => {
  const text = statement([ROWS.slice(0, 3), ROWS.slice(3)]);

  it("reads every line, says which went through a wallet, and which paid off a card", () => {
    expect([isCmb(text), detectSource("x.pdf", text)?.id, cmbPeriod(text)]).toEqual([true, "cmb", { from: "2026-01-01", to: "2026-03-31" }]);
    const rows = parseCmb(text);
    expect(rows.map((r) => [r.date, r.name, r.amount, r.bankType, r.paidWith])).toEqual([
      ["2026-01-05", "Robin Example", 1000, "汇入汇款", undefined],
      ["2026-01-06", "财付通-小面馆", -78, "快捷支付", "经微信"],
      ["2026-01-06", "支付宝（中国）网络技术有限公司", -20, "快捷支付", "经支付宝"],
      ["2026-01-20", "招商银行信用卡中心", -300, "信用卡还款", undefined],
      ["2026-02-01", "某某物业管理有限公司南京市分公司", -98.5, "转账", undefined],
    ]);
    expect(rows[0]).toMatchObject({ account: "China", currency: "CNY", notes: "汇入汇款 · 招商银行储蓄卡(1234)" });
    // Newest first is the same statement, with the same lines in it.
    expect(parseCmb(statement([[...ROWS].reverse()]))).toEqual(rows);
  });

  it("a masked account number shows its last digits; another bank's card and a loan are paid off too, a shop's own credit is spent", () => {
    const masked = statement([[["2026-01-20", "-10.00", "90.00", "银联无卡自助消费", ["某某银行互联还款"]], ["2026-01-21", "-20.00", "70.00", "转账汇款", ["借呗还款户"]], ["2026-01-22", "-30.00", "40.00", "快捷支付", ["某某月付还款"]]]]).replace("6200000000001234", "6200********5678");
    expect(parseCmb(masked).map((r) => [r.bankType, r.notes?.endsWith("(5678)"), r.importId.split("|")[1]])).toEqual([["信用卡还款", true, "6200"], ["信用卡还款", true, "6200"], ["快捷支付", true, "6200"]]);
  });

  it("imports nothing when the balances don't follow, or something can't be read", () => {
    expect(() => parseCmb(statement([ROWS.filter((_, i) => i !== 2)]))).toThrow(/between 2026-01-06 and 2026-01-20.*every transaction/);
    expect(() => parseCmb(statement([[["2026-01-05", "10", "20.00", "x", ["y"]]]]))).toThrow(/amount "10"/);
    expect(() => parseCmb(text.replaceAll("联机余额", "余额"))).toThrow(/not the columns/);
    expect(detectSource("x.pdf", text.replace("交易流水", "回单"))).toBeNull();
  });
});
