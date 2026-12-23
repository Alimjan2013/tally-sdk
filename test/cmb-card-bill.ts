import { pdfWords, type PdfWord } from "../src/core/parsers/cmb";

export type Cells = [bought: string, posted: string, what: string, amount: string, card: string, original?: string];
const X = [69, 140, 211, 545, 671, 797];
/** A bill's pages as a PDF reader gives them, laid out like the bank's, with made-up lines. A text alone is a heading. */
export function bill(made: string, pages: (string | Cells)[][], sums: string[]) {
  const [y, m, d] = made.split("-") as [string, string, string];
  const words: PdfWord[] = [];
  const put = (page: number, x: number, top: number, text: string) => void (text && words.push({ page, x, y: top, text }));
  pages.forEach((rows, i) => {
    const page = i + 1;
    put(page, 146, 105, `招商银行信用卡对账单（个人消费卡账户 ${y}年${m}月）`);
    let top = 140;
    if (!i) {
      put(1, 71, 300, "账单日");
      put(1, 216, 310, `${y}年${m}月${d}日`);
      put(1, 226, 340, `${m === "12" ? Number(y) + 1 : y}年${m === "12" ? "01" : String(Number(m) + 1).padStart(2, "0")}月06日`);
      put(1, 71, 360, "本期应还金额");
      put(1, 240, 370, `¥ ${sums[0]}`);
      ["交易日", "记账日", "交易摘要", "人民币金额", "卡号末四位", "交易地金额"].forEach((t, c) => put(1, X[c]!, 400, t));
      ["Trans", "Post", "Description", "RMB Amount", "Card Number", "Original Trans"].forEach((t, c) => put(1, X[c]!, 410, t));
      top = 430;
    }
    for (const r of rows) {
      if (typeof r === "string") put(page, 69, top, r);
      else r.concat(r[5] ? [] : [r[3]!]).forEach((t, c) => put(page, X[c]! + (c > 2 ? 12 : 0), top, t!));
      top += 18;
    }
    if (page === pages.length) {
      ["本期应还金额", "=", "上期账单金额", "-", "上期还款金额", "+", "本期账单金额", "-", "本期调整金额", "+", "循环利息"].forEach((t, c) => put(page, 80 + c * 70, top, t));
      sums.forEach((t, c) => put(page + 1, 90 + c * 140, 140, `¥ ${t}`));
      put(page + 1, 69, 170, "(2)若您的人民币或美元账户的\"本期应还金额\"为负数");
    }
  });
  return pdfWords(words);
}
