import { describe, expect, it } from "vitest";
import { cmbCardLeftOut, cmbCardPeriod, parseCmbCard } from "../src/core/parsers/cmb-card";
import type { AccountDef } from "../src/core/accounts";
import type { Core, Fact } from "../src/core/project";
import { missingMonths } from "../src/core/start-account";
import { doubles } from "../src/core/steps/doubles";
import { detectSource } from "../src/sources";
import { bill, type Cells } from "./cmb-card-bill";

const PAGES: (string | Cells)[][] = [
  ["还款", ["", "12/20", "手机银行还款", "-1,500.00", "1111"], "分期", ["09/04", "01/04", "分期还款 本金 第5/12期", "500.00", "1111"], ["09/04", "01/04", "分期还款 分期利息 第5/12期", "12.27", "1111"]],
  [["12/30", "01/12", "消费分期-某某数码 本金 第1/12期", "83.33", "2222"], ["12/30", "01/12", "消费分期-某某数码 分期利息 第1/12期", "0.95", "2222"], "消费", ["12/31", "01/01", "财付通-小面馆", "10.39", "3333", "10.39(HK)"], ["01/03", "01/04", "支付宝-菜场12", "20.00", "3333", "20.00(CN)"], "退款", ["01/05", "01/08", "财付通-小面馆", "-10.39", "3333", "-10.39(CN)"]],
];
const SUMS = ["616.55", "1,500.00", "1,500.00", "616.55", "0.00", "0.00"];
const text = bill("2026-01-18", PAGES, SUMS);

describe("China Merchants Bank's credit card bill", () => {
  it("has what was bought on its day, a plan's purchase once, and interest as one line; repayments and instalments are not spending", () => {
    expect([detectSource("x.pdf", text)?.id, cmbCardPeriod(text)]).toEqual(["cmb-card", { from: "2025-12-19", to: "2026-01-18" }]);
    const rows = parseCmbCard(text);
    expect(rows.map((r) => [r.date, r.name, r.amount, r.bankType, r.notes])).toEqual([
      ["2025-12-30", "某某数码", -999.96, "信用卡消费分期", "12期 · 招商银行信用卡(2222)"],
      ["2025-12-31", "小面馆", -10.39, "信用卡消费", "财付通-小面馆 · 招商银行信用卡(3333)"],
      ["2026-01-03", "菜场12", -20, "信用卡消费", "支付宝-菜场12 · 招商银行信用卡(3333)"],
      ["2026-01-05", "小面馆", 10.39, "退款", "财付通-小面馆 · 招商银行信用卡(3333)"],
      ["2026-01-18", "信用卡利息和手续费", -13.22, "信用卡利息和手续费", "招商银行 2026-01"],
    ]);
    expect(new Set(rows.map((r) => r.importId)).size).toBe(rows.length);
  });

  it("takes the interest that stands only in the sums, and a bill where the last one was not paid in full", () => {
    const rows = parseCmbCard(bill("2026-03-31", [["还款", ["", "03/20", "手机银行还款", "-100.00", "1111"], "消费", ["03/02", "03/03", "某店", "50.00", "1111"]]], ["452.50", "500.00", "100.00", "50.00", "0.00", "2.50"]));
    expect(rows.map((r) => [r.date, r.amount])).toEqual([["2026-03-02", -50], ["2026-03-31", -2.5]]);
    expect(cmbCardPeriod(bill("2026-03-31", [[]], SUMS)).from).toBe("2026-03-01");
  });

  it("says what it left out: repayments and the parts of older purchases", () => {
    expect(cmbCardLeftOut(text)).toEqual({ repaid: { lines: 1, amount: 1500 }, instalments: { lines: 1, amount: 500 } });
  });

  it("reads the lines under 其他, or a heading or wording it doesn't know, by their own words, and asks about the rest", () => {
    // The heading can be the last thing on a page, with its lines on the next.
    const pages: (string | Cells)[][] = [
      ["还款", ["", "01/20", "手机银行还款", "-600.00", "1111"], "分期", ["09/04", "02/04", "某种新分期", "7.00", "1111"], "消费", ["01/20", "01/22", "SOME SHOP", "30.00", "3333", "3.70(FI)"], "其他"],
      [["01/20", "01/22", "Card Pay Rebate1", "-20.00", "3333", "-3.00(SG)"], ["01/21", "01/22", "Card1stCashback", "-0.50", "3333", "-0.07(SG)"], ["", "02/01", "年费", "10.00", "3333"], ["", "02/02", "某调整", "-3.00", "3333"], "新栏目", ["02/03", "02/04", "某项目", "4.00", "3333"]],
    ];
    const rows = parseCmbCard(bill("2026-02-18", pages, ["44.05", "616.55", "623.50", "51.00", "0.00", "0.00"]));
    expect(rows.map((r) => [r.date, r.name, r.amount, r.bankType])).toEqual([
      ["2025-09-04", "某种新分期", -7, "信用卡其他"],
      ["2026-01-20", "SOME SHOP", -30, "信用卡消费"],
      ["2026-01-20", "Card Pay Rebate1", 20, "信用卡返现"],
      ["2026-01-21", "Card1stCashback", 0.5, "信用卡返现"],
      ["2026-02-02", "某调整", 3, "信用卡其他"],
      ["2026-02-03", "某项目", -4, "信用卡其他"],
      ["2026-02-18", "信用卡利息和手续费", -10, "信用卡利息和手续费"],
    ]);
  });

  it("imports nothing when the sums don't agree", () => {
    const change = (f: (p: (string | Cells)[][]) => unknown, sums = SUMS) => {
      const p = structuredClone(PAGES);
      f(p);
      return () => parseCmbCard(bill("2026-01-18", p, sums));
    };
    expect(change((p) => p[1]!.pop())).toThrow(/lines come to -873.06, but its sums say -883.45/);
    expect(change(() => 0, ["616.55", "1,500.00", "1,500.00", "616.50", "0.00", "0.00"])).toThrow(/don't add up/);
    expect(() => parseCmbCard(text.replaceAll("本期调整金额", "调整"))).toThrow(/can't find its sums/);
  });
});

describe("the same payment on a wallet's bill", () => {
  const fact = (externalId: string, date: string, origAmount: number, bankType: string, bankNotes: string): Fact => ({ id: externalId, type: "bank", source: "import", externalId, account: "China", date, amount: null, currency: "EUR", data: { bankText: externalId, origAmount, origCurrency: "CNY", bankType, bankNotes }, created: "" });
  const gone = (facts: Fact[]) => doubles({ facts, judgments: [], things: [] } as Core, { id: () => "b" }).flat().flatMap((c) => (c.op === "judge" ? [c.judgment.of] : []));
  const card = () => parseCmbCard(text).map((r) => fact(r.importId, r.date, r.amount, r.bankType!, r.notes!));

  it("counts once, by the card, the amount and the days; a line only the card's bill has stays", () => {
    const wallet = [
      fact("wechat|1", "2025-12-31", -10.39, "商户消费", "微信 · 招商银行信用卡(3333)"),
      fact("wechat|2", "2026-01-03", -20, "商户消费", "微信 · 招商银行信用卡(9999)"),
      fact("wechat|3", "2026-01-02", 10.39, "退款", "微信 · 招商银行信用卡(3333)"),
      fact("alipay|4", "2025-12-30", -1000, "数码电器", "支付宝 · 招商银行信用卡分期(2222) 12期"),
    ];
    expect(gone([...card(), ...wallet]).map((id) => id.split("|").at(-1)).sort()).toEqual(["-1039", "-8333", "1039"]);
  });

  it("a purchase split afterwards is on the card's bill twice, and counts once", () => {
    const whole = fact("cmbcard|2222|2025-12-30|2025-12-31|-100000", "2025-12-30", -1000, "信用卡消费", "某某数码 · 招商银行信用卡(2222)");
    expect(gone([...card(), whole])).toEqual([card()[0]!.id]);
  });
});

describe("one account's lines under two numbers", () => {
  const fact = (number: string, day: string, yuan: number, balance: number, created: string): Fact => {
    const id = `cmb|${number}|2026-01-${day}|CNY|${yuan * 100}|${balance * 100}`;
    return { id, type: "bank", source: "import", externalId: id, account: "China", date: `2026-01-${day}`, amount: null, currency: "EUR", data: { bankText: "x", origAmount: yuan, origCurrency: "CNY", bankType: "缴费", bankNotes: "缴费" }, created };
  };
  const list = (number: string, created: string) => [fact(number, "04", -10, 90, created), fact(number, "05", -20, 70, created), fact(number, "06", -30, 40, created)];
  const [old, late] = [list("6200", "2026-02-01"), list("1234", "2026-03-01")];
  const gone = (facts: Fact[], judgments: Partial<Core["judgments"][number]>[] = []) =>
    doubles({ facts, judgments, things: [] } as unknown as Core, { id: () => "b" }).flat().flatMap((c) => (c.op === "judge" ? [c.judgment.of] : []));
  const said = (of: Fact, field: string, value: unknown, by: string) => ({ id: `${of.id}${field}`, subjectType: "fact" as const, subjectId: of.id, field, value, by: by as "you", undone: null, created: "2026-03-02" });

  it("the newer ones step back, in whatever order they are read, and once", () => {
    expect(gone([...late, ...old]).sort()).toEqual(late.map((f) => f.id).sort());
    expect(gone([...old, ...late], late.map((f) => said(f, "ignore", true, "rule")))).toEqual([]);
  });

  it("the one with your answer stays", () => {
    expect(gone([...old, ...late], [said(late[0]!, "category", "Groceries", "you")]).sort()).toEqual([old[0]!.id, late[1]!.id, late[2]!.id].sort());
    expect(gone([...old, ...late], [said(old[0]!, "category", "Groceries", "you"), said(late[0]!, "category", "Gifts", "you")]).sort()).toEqual(late.map((f) => f.id).sort());
  });

  it("one the wallet's bill has too stays away under both numbers", () => {
    const wallet: Fact = { ...old[0]!, id: "wechat|1", externalId: "wechat|1", data: { ...old[0]!.data, bankNotes: "微信 · 招商银行储蓄卡(1234)" } };
    expect(gone([...old, ...late, wallet]).sort()).toEqual([old[0]!.id, ...late.map((f) => f.id)].sort());
  });

  it("two accounts stay two, though a line of each looks the same", () => {
    const other = [fact("9999", "04", -10, 90, "2026-03-01"), fact("9999", "05", -5, 85, "2026-03-01"), fact("9999", "06", -6, 79, "2026-03-01")];
    expect(gone([...old, ...other])).toEqual([]);
  });
});

it("says which months have no bill yet", () => {
  const covered = [{ source: "wechat", from: "2026-01-01", to: "2026-06-30" }, { source: "cmb-card", from: "2026-01-19", to: "2026-03-18" }];
  const files = [{ from: "2026-04-19", to: "2026-05-18" }];
  expect(missingMonths({ covered } as AccountDef, "cmb-card", files, "2026-07-20")).toEqual(["2026-01", "2026-04", "2026-06", "2026-07"]);
  expect(missingMonths({ covered } as AccountDef, "cmb-card", files, "2026-06-17")).toEqual(["2026-01", "2026-04"]);
  expect(missingMonths(undefined, "cmb-card", [], "2026-07-20")).toEqual([]);
});
