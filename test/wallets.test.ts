import { beforeEach, describe, expect, it, vi } from "vitest";
import { REPAYMENT, isAlipay, isWechat, parseAlipay, parseWechat, seemsForeignCard, walletPeriod } from "../src/core/parsers/wallets";
import { pdfWords } from "../src/core/parsers/cmb";
import { bill } from "./cmb-card-bill";
import { ingest } from "../src/server/bank-rows";
import { runStep } from "../src/core/pipeline";
import { withWaiting } from "../src/core/start-account";
import { viewOf } from "../src/core/view";
import type { RawRow } from "../src/core/types";
import { detectSource } from "../src/sources";
import { tellTally } from "./helpers/know";
import { OWNER, testApp, type TestApp } from "./helpers/app";
import type { LedgerCtx } from "../src/server/context";

let app: TestApp;


// Bills laid out as Alipay and WeChat describe them, with made-up lines.
const alipay = (lines: string[], from = "2026-01-01", to = "2026-03-31") =>
  ["------------------------", "导出信息：", "姓名：示例", `起始时间：[${from} 00:00:00]    终止时间：[${to} 23:59:59]`, "特别提示：", "1.本明细仅供个人对账使用。", "------------------------支付宝（中国）网络技术有限公司  电子客户回单------------------------",
    "交易时间,交易分类,交易对方,对方账号,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号,备注,", ...lines].join("\r\n");
const wechat = (lines: string[], from = "2026-01-01", to = "2026-03-31") =>
  ["微信支付账单明细,,,,,,,,", "微信昵称：[示例],,,,,,,,", `起始时间：[${from} 00:00:00] 终止时间：[${to} 23:59:59],,,,,,,,`, ",,,,,,,,", "----------------------微信支付账单明细列表--------------------,,,,,,,,",
    "交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注", ...lines].join("\n");
const A = {
  meal: "2026-01-05 12:30:00,餐饮美食,小面馆,abc***@x.test,牛肉面,支出,78.00,招商银行信用卡(1234)&红包,交易成功,2026010522001,M1\t,,",
  coat: "2026-02-03 10:00:00,服饰装扮,衣服店,/,外套,支出,390.00,余额宝,交易成功,2026020322002,M2\t,,",
  coatBack: "2026-02-10 10:00:00,退款,衣服店,/,退款-外套,不计收支,390.00,余额宝,退款成功,2026020322002_1,M2\t,,",
  shoes: "2026-02-04 10:00:00,服饰装扮,鞋店,/,鞋,不计收支,200.00,花呗,交易关闭,2026020422003,M3\t,,",
  shoesBack: "2026-02-05 10:00:00,退款,鞋店,/,退款-鞋,不计收支,200.00,花呗,退款成功,2026020422003_1,M3\t,,",
  unpaid: "2026-02-06 10:00:00,日用百货,杂货店,/,没付款,不计收支,55.00,,交易关闭,2026020622004,M4\t,,",
  fund: "2026-01-20 02:00:00,投资理财,余额宝,/,转入,不计收支,5000.00,账户余额,交易成功,2026012022005,,,",
  card: "2026-01-25 09:00:00,信用借还,招商银行,/,信用卡还款,不计收支,1200.00,余额宝,还款成功,2026012522006,,,",
  visa: "2026-01-15 09:00:00,交通出行,地铁,/,车票,支出,7.80,Visa(9999),交易成功,2026011522007,,,",
  fromMe: "2026-01-04 08:00:00,转账红包,Robin Example,/,转账,收入,780.00,余额宝,交易成功,2026010422008,,,",
};
const W = {
  shop: "2026-01-06 18:00:00,商户消费,超市,买菜,支出,¥156.00,零钱,支付成功,4200001,1001,/",
  part: "2026-01-08 18:00:00,商户消费-退款,超市,买菜,收入,¥15.60,零钱,已全额退款,4200001,1001,/",
  gift: "2026-01-10 18:00:00,微信红包,朋友,/,支出,¥50.00,零钱,已全额退还,1000001,/,/",
  topUp: "2026-01-11 18:00:00,零钱提现,招商银行,/,/,¥500.00,招商银行(1234),提现已到账,2000001,/,/",
};

describe("the bills themselves", () => {
  it("Alipay: money out and in, refunds against their purchase, and nothing that stays in the wallet", () => {
    const rows = parseAlipay(alipay(Object.values(A)));
    expect(rows.map((r) => [r.date, r.name, r.amount, r.bankType])).toEqual([
      ["2026-01-05", "小面馆", -78, "餐饮美食"],
      ["2026-02-03", "衣服店", -390, "服饰装扮"],
      ["2026-02-10", "衣服店", 390, "退款·服饰装扮"],
      ["2026-02-04", "鞋店", -200, "服饰装扮"],
      ["2026-02-05", "鞋店", 200, "退款·服饰装扮"],
      ["2026-01-25", "招商银行", -1200, REPAYMENT],
      ["2026-01-15", "地铁", -7.8, "交通出行"],
      ["2026-01-04", "Robin Example", 780, "转账红包"],
    ]);
    expect(rows[0]).toMatchObject({ account: "China", currency: "CNY", paidWith: "招商银行信用卡(1234)" });
    expect(new Set(rows.map((r) => r.importId)).size).toBe(rows.length);
  });

  it("WeChat: the same, a refund in part, and a red packet nobody took", () => {
    const rows = parseWechat(wechat(Object.values(W)));
    expect(rows.map((r) => [r.date, r.amount, r.bankType])).toEqual([["2026-01-06", -156, "商户消费"], ["2026-01-08", 15.6, "退款·商户消费"]]);
    // A sheet's day number is the same moment as its text.
    expect(parseWechat(wechat([W.shop.replace("2026-01-06 18:00:00", "46028.75")]))[0]!.date).toBe("2026-01-06");
  });

  it("a card's purchase counts once: paying the card off is kept as a repayment, whatever the bill calls it", () => {
    const pay = (n: number, type: string, who: string, what: string, way = "支出") => `2026-01-2${n} 09:00:00,${type},${who},/,${what},${way},100.00,余额宝,交易成功,2026012${n}900${n},,,`;
    const rows = parseAlipay(alipay([
      A.meal, pay(0, "信用借还", "招商银行", "信用卡还款"), pay(1, "信用借还", "花呗", "花呗主动还款-2026年01月账单"), pay(2, "转账红包", "某某银行", "信用卡还款"),
      // The fee is money spent, and so is paying back a credit whose purchases no bill here lists.
      pay(3, "信用借还", "花呗", "花呗分期手续费"), pay(4, "日用百货", "某商城", "白条还款"),
    ]));
    expect(rows.filter((r) => r.bankType === REPAYMENT).map((r) => [r.name, r.amount])).toEqual([["招商银行", -100], ["花呗", -100], ["某某银行", -100]]);
    expect(rows.filter((r) => r.bankType !== REPAYMENT).map((r) => [r.name, r.amount])).toEqual([["小面馆", -78], ["花呗", -100], ["某商城", -100]]);
    const w = (id: string, type: string, who: string, what: string) => `2026-01-12 18:00:00,${type},${who},${what},支出,¥100.00,零钱,支付成功,${id},/,/`;
    expect(parseWechat(wechat([W.shop, w("5001", "信用卡还款", "招商银行", "/"), w("5002", "分付还款", "微信分付", "/")])).map((r) => [r.amount, r.bankType === REPAYMENT])).toEqual([[-156, false], [-100, true], [-100, true]]);
  });

  it("keep what was bought, without its numbers, and never a message between people", () => {
    const items = (rows: RawRow[]) => rows.map((r) => r.item);
    expect(items(parseAlipay(alipay([A.meal, A.meal.replace("牛肉面", "订单：P2026010599999;台灯").replace("22001", "22101"), A.fromMe.replace("收入", "支出")])))).toEqual(["牛肉面", "订单：;台灯", undefined]);
    const w = (id: string, type: string, what: string) => `2026-01-12 18:00:00,${type},某人,${what},支出,¥10.00,零钱,支付成功,${id},/,/`;
    expect(items(parseWechat(wechat([W.shop, w("5101", "转账", "转账备注:生日快乐"), w("5102", "扫二维码付款", "收款方备注:二维码收款"), w("5103", "商户消费", "/")])))).toEqual(["买菜", undefined, undefined, undefined]);
  });

  it("are told apart, and say the days they cover", () => {
    const [a, w] = [alipay([A.meal]), wechat([W.shop])];
    expect([isAlipay(a), isWechat(a), isAlipay(w), isWechat(w)]).toEqual([true, false, false, true]);
    expect([detectSource("x.csv", a)?.id, detectSource("x.csv", w)?.id]).toEqual(["alipay", "wechat"]);
    expect(walletPeriod(a)).toEqual({ from: "2026-01-01", to: "2026-03-31" });
    expect(walletPeriod(w)).toEqual({ from: "2026-01-01", to: "2026-03-31" });
    expect(["Visa(9999)", "招商银行信用卡(1234)", "招商银行VISA信用卡(5678)"].map(seemsForeignCard)).toEqual([true, false, false]);
  });

  it("refuses what it can't read whole", () => {
    expect(() => parseAlipay(alipay([A.meal]).replace("收/付款方式", "别的"))).toThrow(/用于个人对账/);
    expect(() => parseAlipay(alipay([A.meal, A.coat.replace("支出", "神秘")]))).toThrow(/神秘/);
    expect(() => parseAlipay(alipay([A.meal.replace("78.00", "abc")]))).toThrow(/amount "abc"/);
    expect(() => parseWechat(wechat([W.shop.replace("2026-01-06", "someday")]))).toThrow(/date/);
    expect(() => parseWechat(wechat([W.shop.replace("4200001", "4.2E+27")]))).toThrow(/order number/);
  });
});

const post = async (path: string, body: unknown) => {
  const res = await app.request(`/api${path}`, { method: "POST", body: JSON.stringify(body), headers: { Authorization: "Bearer t", "content-type": "application/json" } });
  return { status: res.status, body: (await res.json()) as any };
};
const send = (text: string, bank: string, elsewhere?: Record<string, boolean>) => post("/import/statement", { name: "bill.csv", text, bank, elsewhere });
const questions = async (account = "China") => (await post("/accounts/start/preview", { account })).body.questions as { id: string; lines: number; amount: number; suggestion: string | null }[];
/** Answers what is asked about the account, the way the app shows it unless given, and files its lines by it. */
const say = async (given: Record<string, string | null> = {}, account = "China") => {
  const answers = Object.fromEntries((await questions(account)).map((q) => [q.id, q.id in given ? given[q.id] : q.suggestion]));
  expect((await post("/accounts/answers", { account, answers })).body).toEqual({ ok: true });
  await fresh().step("rules");
};
const planned = async (account = "China") => (await say({}, account), (await post("/accounts/start/preview", { account })).body.preview);
/** A store that has read nothing yet: each request in the Worker starts like this. */
const fresh = () => app.store();
const months = async () => {
  const { buildReport } = await import("../src/core/report");
  const store = fresh();
  return Object.fromEntries(buildReport(await store.rows.list({ from: "2025-01-01", to: "2026-12-31" }), await store.know()).months.map((m) => [m.month, [m.spending, m.kept]]));
};

describe("bringing the account in", () => {
  // 1 euro = 7.80 yuan every day.
  beforeEach(async () => {
    app = await testApp({ empty: true });
    vi.stubGlobal("fetch", async (url: string) => {
      const days = Array.from({ length: 100 }, (_, i) => new Date(Date.UTC(2025, 11, 25 + i)).toISOString().slice(0, 10));
      return String(url).includes("frankfurter") ? Response.json({ base: "EUR", rates: Object.fromEntries(days.map((d) => [d, { CNY: 7.8 }])) }) : new Response("{}", { status: 500 });
    });
    await tellTally(app.store(), { me: ["Robin Example"] });
    const eb = (id: string, name: string, amount: number, currency: string, date: string): RawRow => ({ importId: `eb|Travel Money|${currency}.${id}`, account: "Travel Money", date, name, amount, currency, amountHome: currency === "EUR" ? amount : null, fee: 0, bankType: amount > 0 ? "IN" : "OUT" }) as RawRow;
    await ingest({ store: fresh() }, [
      eb("B1", "BALANCE-1 Converted 101.00 EUR to 780.00 CNY", -101, "EUR", "2026-01-03"),
      eb("B1", "BALANCE-1 Converted 101.00 EUR to 780.00 CNY", 780, "CNY", "2026-01-03"),
      eb("T1", "Robin Example", -780, "CNY", "2026-01-03"),
    ]);
  });

  it("changes no number until started, says first what would change, and stopping restores it all", async () => {
    const before = await months();
    expect(before["2026-01"]![0]).toBe(101);
    const preview = (await post("/import/preview", { files: [{ name: "a.csv", text: alipay(Object.values(A)) }, { name: "w.csv", text: wechat(Object.values(W)) }, { name: "bad.csv", text: alipay([A.coat.replace("支出", "神秘")]) }] })).body.files;
    expect(preview[0]).toMatchObject({ bank: "alipay", waits: true, from: "2026-01-01", to: "2026-03-31", total: 7 });
    expect(preview[0].cards.find((c: any) => c.name === "Visa(9999)")).toMatchObject({ elsewhere: true, lines: 1 });
    expect(preview[2].error).toMatch(/神秘/);
    expect(await months()).toEqual(before);

    expect((await send(alipay(Object.values(A)), "alipay")).body).toMatchObject({ errors: [] });
    expect((await send(wechat(Object.values(W)), "wechat")).body).toMatchObject({ errors: [] });
    expect((await post("/import/finish", { from: "2026-01-01" })).status).toBe(200);
    expect(await months()).toEqual(before);

    const plan = await planned();
    expect(plan).toMatchObject({ from: "2026-01-01", noValue: 0, lines: 9, transfers: [{ amountHome: -101 }] });
    // January: 101 sent is a move now; 78 + 156 - 15.60 yuan of shopping counts. February's purchases all came back.
    const jan = plan.months.find((m: any) => m.month === "2026-01");
    expect([jan.before.spending, jan.after.spending]).toEqual([101, 28]);
    expect(await months()).toEqual(before);

    expect((await post("/accounts/start", { account: "China" })).body).toEqual({ from: "2026-01-01" });
    await post("/import/finish", { from: "2026-01-01" });
    const after = await months();
    for (const m of plan.months) expect([m.month, after[m.month]?.[0] ?? 0, after[m.month]?.[1] ?? 0]).toEqual([m.month, m.after.spending, m.after.kept]);
    const rows = await fresh().rows.list({ from: "2026-01-01", to: "2026-01-31" });
    expect(rows.filter((r) => r.name === "Robin Example").map((r) => [r.account, r.kind, r.needsReview])).toEqual(expect.arrayContaining([["Travel Money", "Move", false], ["China", "Move", false]]));

    // The next transfer is a move by itself.
    await ingest({ store: fresh() }, [{ importId: "eb|Travel Money|CNY.T2", account: "Travel Money", date: "2026-03-20", name: "Robin Example", amount: -78, currency: "CNY", amountHome: null, fee: 0, bankType: "OUT" } as RawRow]);
    const next = (await fresh().rows.list({ from: "2026-03-20", to: "2026-03-20" }))[0]!;
    expect(next.kind).toBe("Move");

    expect((await post("/accounts/stop", { account: "China" })).status).toBe(200);
    const back = await months();
    expect(back["2026-01"]).toEqual(before["2026-01"]);
    expect(back["2026-02"]).toEqual(before["2026-02"]);
    expect(await planned()).toBeTruthy();
  });

  it("money that came back whole is no question and no spending; one that fits two people still is", async () => {
    const w = (day: string, type: string, who: string, what: string, way: string, amount: string, id: string, paid = "零钱") => `2026-02-${day} 18:00:00,${type},${who},${what},${way},¥${amount},${paid},支付成功,${id},/,/`;
    const note = "转账备注:微信转账";
    await fresh().tell({ categories: ["Gifts"] });
    await send(wechat([
      w("01", "转账", "朋友甲", note, "支出", "100.00", "7001"), w("02", "退款", "/", note, "收入", "100.00", "7002"),
      // The same sum on the same day, told apart by what paid it.
      w("05", "转账", "朋友甲", note, "支出", "50.00", "7003"), w("05", "转账", "朋友乙", note, "支出", "50.00", "7004", "某银行储蓄卡(1111)"), w("06", "退款", "/", note, "收入", "50.00", "7005"),
      // Nothing tells these two apart.
      w("08", "转账", "朋友甲", note, "支出", "60.00", "7006"), w("08", "转账", "朋友乙", note, "支出", "60.00", "7007"), w("09", "退款", "/", note, "收入", "60.00", "7008"),
      // Weeks later it is another transfer's.
      w("10", "转账", "朋友甲", note, "支出", "70.00", "7009"), w("20", "退款", "/", note, "收入", "70.00", "7010"),
      w("11", "微信红包", "朋友乙", "/", "支出", "20.00", "7011"), w("12", "退款", "/", "微信红包-退款", "收入", "20.00", "7012"),
      w("13", "商户消费", "会议中心", "/", "支出", "300.00", "7013"), w("17", "退款", "会议中心", "/", "收入", "300.00", "7014"),
      w("14", "商户消费", "超市", "/", "支出", "90.00", "7015"), w("17", "退款", "超市", "/", "收入", "30.00", "7016"),
    ], "2026-02-01"), "wechat");
    await say({ "red-packet-out": "Gifts" });
    expect((await post("/accounts/start", { account: "China" })).status).toBe(200);
    await post("/import/finish", { from: "2026-01-01" });
    const rows = (await fresh().rows.list({ from: "2026-02-01", to: "2026-02-28" })).filter((r) => r.account === "China");
    const moved = rows.filter((r) => r.kind === "Move");
    expect(moved.map((r) => r.origAmount).sort((a, b) => a! - b!)).toEqual([-300, -100, -50, -20, 20, 50, 100, 300]);
    expect(moved.every((r) => !r.needsReview && !r.category && r.to === "China")).toBe(true);
    expect(moved.find((r) => r.origAmount === -50)!.name).toBe("朋友甲");
    expect(rows.filter((r) => r.kind !== "Move" && r.needsReview).map((r) => r.origAmount).sort((a, b) => a! - b!)).toEqual([-90, -70, -60, -60, -50]);
  });

  it("the same bill twice, or one that overlaps it, adds nothing twice", async () => {
    await send(alipay([A.meal, A.coat]), "alipay");
    const count = async () => (await app.db("ledger", OWNER).query("select count(*) as n from facts where account = 'China'"))[0].n;
    expect(await count()).toBe(2);
    await send(alipay([A.meal, A.coat]), "alipay");
    await send(alipay([A.coat, A.coatBack], "2026-02-01", "2026-04-30"), "alipay");
    expect(await count()).toBe(3);
    const china = (await fresh().accounts.list()).find((a) => a.name === "China")!;
    expect(china).toMatchObject({ countsFrom: null, covered: [{ source: "alipay", from: "2026-01-01", to: "2026-04-30" }] });
  });

  it("a long bill goes in a month at a time, and covers the same days", async () => {
    const part = (from: string, to: string) => post("/import/statement", { name: "a.csv", text: alipay(Object.values(A)), bank: "alipay", days: { from, to } });
    expect((await part("2026-01-01", "2026-01-31")).body).toMatchObject({ created: 3 });
    expect((await part("2026-02-01", "2026-02-28")).body).toMatchObject({ created: 4 });
    expect((await part("2026-03-01", "2026-03-31")).body).toMatchObject({ created: 0, errors: [] });
    expect((await fresh().accounts.list()).find((a) => a.name === "China")!.covered).toEqual([{ source: "alipay", from: "2026-01-01", to: "2026-03-31" }]);
    expect((await part("2026", "x")).status).toBe(400);
  });

  it("money sent on to your own bank card in China is not spent", async () => {
    await send(alipay([A.meal, A.fromMe.replace("收入", "支出").replace("2026010422008", "2026010422009")]), "alipay");
    expect((await planned()).months[0].after.spending).toBe(10);
  });

  it("asks what only you can say, once, before it counts: nothing is filed by a category that only looks right", async () => {
    const packet = (id: string, way: string, amount: string) => `2026-01-12 18:00:00,微信红包（单发）,朋友,/,${way},¥${amount},零钱,支付成功,${id},/,/`;
    await fresh().tell({ categories: ["Eating out", "Shopping", "Books", "Travel"] });
    await send(alipay([A.meal, A.coat, A.coatBack, "2026-01-07 10:00:00,图书教育,书店,/,书,支出,39.00,余额宝,交易成功,2026010722009,,,", "2026-01-08 10:00:00,酒店旅游,旅馆,/,房,支出,300.00,余额宝,交易成功,2026010822010,,,"]), "alipay");
    await send(wechat([W.shop, packet("6001", "支出", "78.00"), packet("6002", "收入", "7.80")]), "wechat");
    const rows = async () => Object.fromEntries(withWaiting(viewOf(await app.store().store.load())).rows.filter((r) => r.account === "China").map((r) => [`${r.name} ${r.origAmount}`, [r.kind, r.category, r.needsReview]]));
    expect(Object.values(await rows()).every(([, category, review]) => !category && review)).toBe(true);
    expect((await questions()).sort((a, b) => a.id.localeCompare(b.id, "en"))).toEqual([
      { id: "red-packet-in", lines: 1, amount: 7.8, suggestion: "Other Income" },
      { id: "red-packet-out", lines: 1, amount: 78, suggestion: "Gifts" },
      { id: "酒店旅游", lines: 1, amount: 300, suggestion: "Travel" },
      { id: "餐饮美食", lines: 1, amount: 78, suggestion: "Eating out" },
      { id: "服饰装扮", lines: 2, amount: 0, suggestion: "Shopping" },
      { id: "图书教育", lines: 1, amount: 39, suggestion: "Books" },
    ].sort((a, b) => a.id.localeCompare(b.id, "en")));
    expect((await post("/accounts/start/preview", { account: "China" })).body.preview).toBeNull();
    expect((await post("/accounts/start", { account: "China" })).status).toBe(400);
    // No model is asked about lines you are about to file yourself.
    let asked = 0;
    const ask = async (list: any[]) => ((asked += list.length), { answers: [] });
    await runStep(app.store().store, "model", { ask });
    expect(asked).toBe(0);

    expect((await post("/accounts/answers", { account: "China", answers: { 餐饮美食: 3 } })).status).toBe(400);
    expect((await post("/accounts/answers", { account: "China", answers: { nonsense: "Gifts" } })).status).toBe(400);
    await say({ "red-packet-out": null, "red-packet-in": null, 服饰装扮: null });
    const now = await rows();
    expect(now["小面馆 -78"]).toEqual(["Spend", "Eating out", false]);
    expect(now["书店 -39"]).toEqual(["Spend", "Books", false]);
    expect(now["旅馆 -300"]).toEqual(["Spend", "Travel", false]);
    expect([now["朋友 -78"]![2], now["朋友 7.8"]![2], now["衣服店 -390"]![2]]).toEqual([true, true, true]);
    // Answered is answered, "ask me each time" too; the next bill is filed by it.
    expect(await questions()).toEqual([]);
    await runStep(app.store().store, "model", { ask });
    expect(asked).toBe(2);
    await send(alipay(["2026-02-20 12:30:00,餐饮美食,烤肉店,/,晚饭,支出,156.00,余额宝,交易成功,2026022022011,,,"]), "alipay");
    expect((await rows())["烤肉店 -156"]).toEqual(["Spend", "Eating out", false]);
    expect((await post("/accounts/start", { account: "China" })).status).toBe(200);
  });

  it("the rules an earlier version made stay as they are, counting or waiting: nothing is asked again and no line moves", async () => {
    await send(alipay([A.meal, A.coat, A.visa, "2026-01-08 10:00:00,酒店旅游,旅馆,/,房,支出,300.00,余额宝,交易成功,2026010822010,,,"]), "alipay", { "Visa(9999)": false });
    await send(wechat(["2026-01-12 18:00:00,微信红包（单发）,朋友,/,支出,¥78.00,零钱,支付成功,6001,/,/"]), "wechat");
    const store = () => app.store().store;
    const old = (id: string, order: number, bankType: string[], category: string, direction?: string) => ({ op: "putThing" as const, thing: { type: "rule" as const, key: `China:${id}`, name: `China:${id}`, data: { list: "row", order, when: { account: "China", ...(direction ? { direction } : {}), bankType }, then: { kind: "Spend", category } } } });
    const both = (...types: string[]) => types.flatMap((t) => [t, `退款·${t}`]);
    await store().apply([
      old("type-0", -93, both("餐饮美食"), "Eating out"), old("type-1", -92, both("交通出行", "酒店旅游", "爱车养车"), "Transport"), old("type-5", -91, both("服饰装扮", "图书教育"), "Shopping"),
      old("gift", -87, ["微信红包", "微信红包（单发）"], "Gifts", "out"),
    ]);
    await fresh().step("rules");
    const filed = async () => withWaiting(viewOf(await store().load())).rows.filter((r) => r.account === "China").map((r) => [r.name, r.kind, r.category, r.needsReview]).sort();
    const choices = async () => (await store().load()).things.filter((t) => /:(type|gift|red)/.test(t.key ?? "")).map((t) => [t.key, t.data]).sort();
    const [was, rules] = [await filed(), await choices()];
    expect(was).toEqual([["地铁", "Spend", "Transport", false], ["小面馆", "Spend", "Eating out", false], ["旅馆", "Spend", "Transport", false], ["朋友", "Spend", "Gifts", false], ["衣服店", "Spend", "Shopping", false]].sort());
    expect(await questions()).toEqual([]);
    // Categories that would fit better make no rule by themselves.
    await fresh().tell({ categories: ["Travel", "Books"] });
    expect((await post("/accounts/start", { account: "China" })).status).toBe(200);
    const counted = await months();
    await post("/import/finish", { from: "2026-01-01" });
    expect([await filed(), await choices(), await months()]).toEqual([was, rules, counted]);
    await post("/accounts/stop", { account: "China" });
    await post("/import/finish", { from: "2026-01-01" });
    expect([await filed(), await choices(), await questions()]).toEqual([was, rules, []]);
  });

  it("an account of yours that already has the bill's name keeps its lines and numbers: the bill gets one of its own", async () => {
    await fresh().tell({ accounts: [{ name: "China" }] });
    await ingest({ store: fresh() }, [{ importId: "x1", account: "China", date: "2026-01-02", name: "Tea house", amount: -20, currency: "EUR", amountHome: null, fee: 0, bankType: "CARD" } as RawRow]);
    const before = await months();
    const file = (await post("/import/preview", { files: [{ name: "a.csv", text: alipay([A.meal]) }] })).body.files[0];
    expect(file).toMatchObject({ waits: true, total: 1 });
    await send(alipay([A.meal]), "alipay");
    await send(wechat([W.shop]), "wechat");
    expect(await months()).toEqual(before);
    const accounts = (await fresh().accounts.list()).filter((a) => a.name.startsWith("China"));
    expect(accounts.map((a) => [a.name, a.countsFrom, a.covered?.map((c) => c.source)])).toEqual([["China", undefined, undefined], ["China CNY", null, ["alipay", "wechat"]]]);
    expect(await planned("China CNY")).toMatchObject({ lines: 2 });
    await post("/accounts/start", { account: "China CNY" });
    // Once it counts, the next bill still goes there.
    await send(alipay([A.coat]), "alipay");
    expect((await app.db("ledger", OWNER).query("select account, count(*) as n from facts where account like 'China%' group by 1 order by 1"))).toEqual([{ account: "China", n: 1 }, { account: "China CNY", n: 3 }]);
  });

  it("knows your own money from abroad by who sent it, red packets as you said, and asks about a shop once", async () => {
    const [abroad, friend] = ["Example Robin", "Someone Else"].map((who, i) => `2026-01-1${i} 08:00:00,其他,跨境收款,/,跨境收款-来自${who},收入,780.00,余额宝,交易成功,202601${i}22010,,,`);
    const paid = (id: string, type: string, who: string) => `2026-01-12 18:00:00,${type},${who},/,支出,¥78.00,零钱,支付成功,${id},/,/`;
    await send(alipay([abroad!, friend!]), "alipay");
    await send(wechat([paid("6001", "商户消费", "杂货铺"), paid("6002", "商户消费", "杂货铺"), paid("6003", "转账", "朋友"), paid("6004", "微信红包（单发）", "朋友")]), "wechat");
    await say();
    const store = app.store().store;
    const china = async () => withWaiting(viewOf(await store.load())).rows.filter((r) => r.account === "China");
    const find = async (id: string) => {
      const fact = (await store.load()).facts.find((f) => f.externalId?.includes(id))!;
      return (await china()).find((r) => r.id === fact.id)!;
    };
    expect(await find("202601022010")).toMatchObject({ kind: "Move", needsReview: false });
    expect(await find("202601122010")).toMatchObject({ about: "person-in", needsReview: true });
    expect(await find("6003")).toMatchObject({ about: "person-out", needsReview: true });
    expect(await find("6004")).toMatchObject({ kind: "Spend", category: "Gifts", needsReview: false });

    const asked: string[] = [];
    const ask = async (rows: any[]) => (asked.push(...rows.map((r) => r.name)), { answers: rows.map((r) => ({ id: r.id, kind: "Spend" as const, category: "Shopping", confidence: 0.95, reason: "" })) });
    expect(await runStep(store, "model", { ask })).toMatchObject({ byModel: 2 });
    expect(asked).toEqual(["杂货铺"]);
    expect((await china()).filter((r) => r.category === "Shopping")).toHaveLength(2);
  });

  it("a waiting account's rules get better with tally, for the lines already there too", async () => {
    await send(alipay([`2026-01-10 08:00:00,其他,跨境收款,/,跨境收款-来自Example Robin,收入,780.00,余额宝,交易成功,20260110220,,,`]), "alipay");
    // Each time as a new request reads it.
    const load = () => app.store().store.load();
    const rows = async () => withWaiting(viewOf(await load())).rows.filter((r) => r.account === "China");
    const ruleNames = async () => (await load()).things.filter((t) => t.type === "rule" && t.name.startsWith("China:")).map((t) => t.name).sort();
    const now = await ruleNames();
    // As an earlier version left it: no rule for this line, one that is gone now, and the line asking who it was from.
    const store = app.store().store;
    const core = await store.load();
    const rule = core.things.find((t) => t.key === "China:from-abroad")!;
    const line = core.facts.find((f) => f.account === "China")!;
    await store.apply([
      { op: "removeThing", id: rule.id },
      { op: "putThing", thing: { type: "rule", key: "China:old", name: "China:old", data: { list: "row", order: -200, when: { account: "Nowhere" }, then: { kind: "Move" } } } },
      ...core.judgments.filter((j) => j.subjectId === line.id && j.by === "rule").map((j) => ({ op: "undoJudgment" as const, id: j.id })),
      ...Object.entries({ kind: "Spend", review: true, about: "person-in" }).map(([field, value]) => ({ op: "judge" as const, judgment: { of: line.id, field, value, by: "rule" as const } })),
    ], core);
    expect((await rows())[0]).toMatchObject({ about: "person-in", needsReview: true });
    await post("/import/finish", { from: "2026-01-01" });
    expect(await ruleNames()).toEqual(now);
    expect((await rows())[0]).toMatchObject({ kind: "Move", needsReview: false });
    expect((await rows())[0]!.about).toBeUndefined();
    const { judgments } = await load();
    await post("/import/finish", { from: "2026-01-01" });
    expect((await load()).judgments).toHaveLength(judgments.length);
  });

  /** One printed line of a PDF: its cells, left to right. */
  const at = (y: number, cells: string[]) => cells.map((text, i) => ({ page: 1, x: 40 + i * 80, y, text }));

  it("a bank's own list: what the wallets' bills have is left out, and paying off a card is not spending", async () => {
    await send(alipay([A.meal]), "alipay");
    const text = pdfWords([
      ...at(20, ["招商银行交易流水"]), ...at(30, ["2026-01-01--2026-03-31"]), ...at(40, ["账号：6200000000001234"]),
      ...at(60, ["记账日期", "货币", "交易金额", "联机余额", "交易摘要", "对手信息"]),
      ...at(90, ["2026-01-05", "CNY", "-78.00", "922.00", "快捷支付", "支付宝-小面馆"]),
      ...at(120, ["2026-01-20", "CNY", "-300.00", "622.00", "信用卡自动还款", "信用卡中心"]),
      ...at(150, ["2026-01-21", "CNY", "-156.00", "466.00", "缴费", "某水务"]),
    ]);
    const file = (await post("/import/preview", { files: [{ name: "a.pdf", text }] })).body.files[0];
    expect(file).toMatchObject({ bank: "cmb", total: 2, waits: true, cards: [{ name: "经支付宝", elsewhere: true, lines: 1 }] });
    expect((await send(text, "cmb")).body).toMatchObject({ created: 2, errors: [] });
    expect((await planned()).months[0].after.spending).toBe(30);
    await post("/accounts/start", { account: "China" });
    expect((await fresh().rows.list()).find((r) => r.bankName === "信用卡中心" || r.name === "信用卡中心")).toMatchObject({ kind: "Move", needsReview: false });
  });

  it("a payment on the wallet's bill and on the bank's list, under the shop's name, counts once, whichever came first", async () => {
    const lines = [["2026-01-04", "780.00", "汇入汇款", "某网商银行"], ["2026-01-06", "-23.40", "快捷支付", "保险店"], ["2026-01-06", "-23.40", "快捷支付", "保险店"], ["2026-01-07", "-23.40", "快捷支付", "保险店"], ["2026-01-08", "-78.00", "快捷支付", "别的店"], ["2026-01-09", "3000.00", "基金快速赎回", "某基金管理有限公司"], ["2026-01-10", "8000.00", "信用卡E招贷", "Robin Example"], ["2026-01-21", "0.13", "账户结息", "应付利息"]];
    let balance = 0;
    const text = pdfWords([...at(20, ["招商银行交易流水"]), ...at(40, ["账号：6200000000001234"]), ...at(60, ["记账日期", "货币", "交易金额", "联机余额", "交易摘要", "对手信息"]), ...lines.flatMap(([d, a, sum, who], i) => at(90 + i * 30, [d!, "CNY", a!, (balance = Math.round((balance + Number(a)) * 100) / 100).toFixed(2), sum!, who!]))]);
    const paid = (id: string) => `2026-01-06 18:00:00,商户消费,保险店,/,支出,¥23.40,招商银行储蓄卡(1234),支付成功,${id},/,/`;
    const bills = async () => {
      await send(wechat([paid("7001"), paid("7002")]), "wechat");
      await send(alipay([A.fromMe.replace("余额宝", "招商银行储蓄卡(1234)")]), "alipay");
    };
    const after = async () => {
      const l = withWaiting(viewOf(await app.store().store.load()));
      return l.rows.filter((r) => r.account === "China").map((r) => [r.date, r.origAmount, r.kind, r.needsReview]).sort((a, b) => String(a).localeCompare(String(b)));
    };
    const want = [["2026-01-04", 780, "Move", false], ["2026-01-06", -23.40, "Spend", true], ["2026-01-06", -23.40, "Spend", true], ["2026-01-07", -23.40, "Spend", true], ["2026-01-08", -78, "Spend", true], ["2026-01-09", 3000, "Move", false], ["2026-01-10", 8000, "Move", false], ["2026-01-21", 0.13, "Earn", false]];
    await send(text, "cmb");
    await bills();
    expect(await after()).toEqual(want);
    await post("/import/finish", { from: "2026-01-01" });
    expect(await after()).toEqual(want);
  });

  it("the bank's next statement of the same account, its number printed in another way, adds only its new lines", async () => {
    type Line = [string, string, string, string];
    const statement = (number: string, start: number, lines: Line[]) => {
      let balance = start;
      return pdfWords([...at(20, ["招商银行交易流水"]), ...at(40, [`账号：${number}`]), ...at(60, ["记账日期", "货币", "交易金额", "联机余额", "交易摘要", "对手信息"]), ...lines.flatMap(([d, a, sum, who], i) => at(90 + i * 30, [d, "CNY", a, (balance = Math.round((balance + Number(a)) * 100) / 100).toFixed(2), sum, who]))]);
    };
    const first: Line[] = [["2026-01-04", "-10.00", "缴费", "某水务"], ["2026-01-06", "-23.40", "快捷支付", "保险店"], ["2026-01-20", "-300.00", "信用卡还款", "Robin Example"]];
    await send(wechat(["2026-01-06 18:00:00,商户消费,保险店,/,支出,¥23.40,招商银行储蓄卡(1234),支付成功,7001,/,/"]), "wechat");
    await send(statement("6200********1234", 1000, first), "cmb");
    const next = statement("6200000000001234", 990, [...first.slice(1), ["2026-01-25", "-12.00", "缴费", "某水务"]]);
    expect((await post("/import/preview", { files: [{ name: "b.pdf", text: next }] })).body.files[0]).toMatchObject({ total: 3, duplicates: 2 });
    expect((await send(next, "cmb")).body).toMatchObject({ created: 1 });
    // Statements printed either way in turn, then one over all of it: nothing comes in twice.
    const more: Line[] = [["2026-02-03", "-1.00", "缴费", "某水务"], ["2026-02-04", "-2.00", "缴费", "某水务"], ["2026-02-05", "-3.00", "缴费", "某水务"]];
    const last: Line = ["2026-03-03", "-4.00", "缴费", "某水务"];
    const all: Line[] = [...first, ["2026-01-25", "-12.00", "缴费", "某水务"], ...more, last];
    expect((await send(statement("6200********1234", 654.6, more), "cmb")).body).toMatchObject({ created: 3 });
    expect((await send(statement("6200000000001234", 648.6, [last]), "cmb")).body).toMatchObject({ created: 1 });
    expect((await send(statement("6200********1234", 1000, all), "cmb")).body).toMatchObject({ created: 0 });
    // Another account of the same bank: a line that happens to look the same is its own.
    const other = statement("6200000000009999", 966.6 + 10, [["2026-01-19", "-10.00", "缴费", "某水务"], ["2026-01-20", "-300.00", "信用卡还款", "Robin Example"], ["2026-01-22", "-5.00", "缴费", "某水务"]]);
    expect((await send(other, "cmb")).body).toMatchObject({ created: 3 });
  });

  it("a credit card's bill adds only what no wallet has, and its interest; the preview says which months are missing", async () => {
    await send(alipay([A.meal]), "alipay");
    const text = bill("2026-02-18", [["还款", ["", "01/20", "手机银行还款", "-300.00", "1234"], "分期", ["09/04", "02/04", "分期还款 本金 第6/12期", "500.00", "1234"], ["09/04", "02/04", "分期还款 分期利息 第6/12期", "7.80", "1234"], "消费", ["01/05", "01/20", "支付宝-小面馆", "78.00", "1234"], ["01/25", "01/26", "某商场", "156.00", "1234"]]], ["741.80", "300.00", "300.00", "741.80", "0.00", "0.00"]);
    const { files, missing } = (await post("/import/preview", { files: [{ name: "a.pdf", text }] })).body;
    expect(files[0]).toMatchObject({ bank: "cmb-card", total: 3, waits: true, from: "2026-01-19", to: "2026-02-18" });
    expect(missing[0].months.slice(0, 2)).toEqual(["2026-01", "2026-03"]);
    expect((await send(text, "cmb-card")).body).toMatchObject({ created: 3, errors: [] });
    await post("/import/finish", { from: "2026-01-01" });
    const preview = await planned();
    expect(preview).toMatchObject({ from: "2026-01-01", lines: 3 });
    // 78 + 156 yuan in January, 7.80 of interest in February.
    expect(preview.months.map((m: any) => [m.month, m.after.spending])).toEqual([["2026-01", 30], ["2026-02", 1]]);
    expect((await send(text, "cmb-card")).body).toMatchObject({ created: 0 });
  });

  it("bills that come in any order and overlap count each payment once", async () => {
    const statement = (lines: string[][]) => pdfWords([...at(20, ["招商银行交易流水"]), ...at(40, ["账号：6200000000005678"]), ...at(60, ["记账日期", "货币", "交易金额", "联机余额", "交易摘要", "对手信息"]), ...lines.flatMap((l, i) => at(90 + i * 30, [l[0]!, "CNY", ...l.slice(1)]))]);
    const saved = [["2026-01-10", "-39.00", "961.00", "快捷支付", "水果店"], ["2026-01-12", "-39.00", "922.00", "快捷支付", "水果店"], ["2026-01-20", "-15.60", "906.40", "快捷支付", "书店"]];
    const card = bill("2026-01-18", [["消费", ["01/05", "01/06", "支付宝-小面馆", "78.00", "1234"], ["01/07", "01/08", "某商场", "156.00", "1234"]]], ["234.00", "0.00", "0.00", "234.00", "0.00", "0.00"]);
    const fruit = (day: string, id: string) => `2026-01-${day} 18:00:00,商户消费,水果店,/,支出,¥39.00,招商银行储蓄卡(5678),支付成功,${id},/,/`;
    const files: Record<string, [string, string]> = {
      card: [card, "cmb-card"],
      saved: [statement(saved.slice(0, 2)), "cmb"],
      savedLater: [statement(saved.slice(1)), "cmb"],
      alipay: [alipay([A.meal], "2026-01-01", "2026-01-15"), "alipay"],
      alipayLater: [alipay([A.meal], "2026-01-01", "2026-01-31"), "alipay"],
      wechat: [wechat([fruit("10", "8001")], "2026-01-01", "2026-01-11"), "wechat"],
      wechatLater: [wechat([fruit("10", "8001"), fruit("12", "8002")], "2026-01-01", "2026-01-31"), "wechat"],
    };
    const spent = async () => withWaiting(viewOf(await app.store().store.load())).rows.filter((r) => r.account === "China" && r.kind === "Spend").map((r) => `${r.date} ${r.origAmount}`).sort();
    const want = ["2026-01-05 -78", "2026-01-07 -156", "2026-01-10 -39", "2026-01-12 -39", "2026-01-20 -15.6"];
    // The banks' own first, the wallets' weeks later; then each of them once more.
    for (const name of ["card", "saved", "savedLater", "alipay", "wechat", "wechatLater", "alipayLater", "saved", "card"]) expect((await send(...files[name]!)).body.errors).toEqual([]);
    await post("/import/finish", { from: "2026-01-01" });
    expect(await spent()).toEqual(want);
  });

  it("a credit card's bills alone can start the account too", async () => {
    await send(bill("2026-01-18", [["消费", ["01/05", "01/06", "某商场", "156.00", "1234"]]], ["156.00", "0.00", "0.00", "156.00", "0.00", "0.00"]), "cmb-card");
    expect(await planned()).toMatchObject({ from: "2025-12-19", lines: 1 });
  });

  it("cashback lowers what the card cost, and only a line it can't tell asks", async () => {
    const text = bill("2026-02-18", [["消费", ["01/20", "01/22", "SOME SHOP", "78.00", "1234"], "其他", ["01/20", "01/22", "Card Rebate1", "-15.60", "1234"], ["02/01", "02/02", "某项目", "7.80", "1234"]]], ["70.20", "0.00", "0.00", "70.20", "0.00", "0.00"]);
    expect((await post("/import/preview", { files: [{ name: "a.pdf", text }] })).body.files[0]).toMatchObject({ total: 3, leftOut: { repaid: { lines: 0 } } });
    await send(text, "cmb-card");
    const rows = withWaiting(viewOf(await app.store().store.load())).rows.filter((r) => r.account === "China");
    expect(rows.map((r) => [r.name, r.kind, r.needsReview]).sort()).toEqual([["Card Rebate1", "Spend", false], ["SOME SHOP", "Spend", true], ["某项目", "Spend", true]]);
    const [january] = (await planned()).months;
    expect(january.after.spending - january.before.spending).toBe(8);
  });

  it("a longer look back doesn't ask again about a transfer you answered", async () => {
    await ingest({ store: fresh() }, [{ importId: "eb|Everyday|EUR.9", account: "Everyday", date: "2026-01-08", name: "Payment from Robin Example", amount: 50, currency: "EUR", amountHome: 50, fee: 0, bankType: "IN" } as RawRow]);
    const row = async () => (await fresh().rows.list({ from: "2026-01-08", to: "2026-01-08" }))[0]!;
    await post("/import/finish", { from: "2026-01-01" });
    expect(await row()).toMatchObject({ kind: "Move", needsReview: true });
    await fresh().rows.update((await row()).id, { needsReview: false });
    await post("/import/finish", { from: "2026-01-01" });
    expect((await row()).needsReview).toBe(false);
  });

  it("only money sent to yourself becomes a move, not every line that names you as the payer", async () => {
    const paid = (id: string, name: string, amount: number): RawRow => ({ importId: `eb|Business|EUR.${id}`, account: "Business", date: "2026-01-08", name, amount, currency: "EUR", amountHome: amount, fee: 0, bankType: "OUT" }) as RawRow;
    await ingest({ store: fresh() }, [paid("1", "Payer: ROBIN EXAMPLE | Payee: Corner Shop | Msg: 1", -12), paid("2", "Travel Money: Robin Example -> Video Club | Cat: Bills", -7), paid("3", "Payer: ROBIN EXAMPLE | Payee: Robin Example | Msg: own", -50)]);
    for (const r of await fresh().rows.list({ from: "2026-01-08", to: "2026-01-08" })) await fresh().rows.update(r.id, { kind: "Spend", category: "Shopping", needsReview: false });
    await send(alipay([A.meal]), "alipay");
    const { transfers } = await planned();
    expect(transfers.map((t: any) => t.amountHome).sort()).toEqual([-101, -50]);
  });

  it("the notice about last month's bills comes once the account counts, and goes when the file is in", async () => {
    const { billsNow } = await import("../src/server/ingest");
    const { listAlerts } = await import("../src/sqlite/alerts");
    const open = async () => (await listAlerts(app.db("ledger", OWNER))).filter((a) => a.kind === "bills_missing").map((a) => a.ref);
    const monthEnd = new Date(new Date().setUTCDate(0)).toISOString().slice(0, 10);
    await send(alipay([A.meal], "2026-01-01", "2026-01-10"), "alipay");
    await billsNow({ store: app.store() } as LedgerCtx);
    expect(await open()).toEqual([]);
    await say();
    const { from } = (await post("/accounts/start", { account: "China" })).body;
    await post("/import/finish", { from });
    expect(await open()).toEqual([monthEnd.slice(0, 7)]);
    await send(alipay([A.coat], "2026-01-11", monthEnd), "alipay");
    await post("/import/finish", { from: "2026-02-03" });
    expect(await open()).toEqual([]);
  });

  it("a card you say isn't in tally counts, and the answer is remembered", async () => {
    await send(alipay([A.visa]), "alipay", { "Visa(9999)": false });
    expect((await post("/import/preview", { files: [{ name: "a.csv", text: alipay([A.visa]) }] })).body.files[0]).toMatchObject({ duplicates: 1, cards: [{ elsewhere: false }] });
  });

  it("counts from the day both bills are there", async () => {
    await send(alipay([A.meal]), "alipay");
    await send(wechat([W.shop], "2026-01-06"), "wechat");
    expect(await planned()).toMatchObject({ from: "2026-01-06", lines: 1, transfers: [] });
    expect((await post("/accounts/start", { account: "Travel Money" })).status).toBeGreaterThanOrEqual(400);
  });
});
