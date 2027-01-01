/** What an AI connected over MCP can reach (src/server/mcp): whose data, with which token, and what is left out. */
import type { LedgerStore } from "../src/sqlite/ledger";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ISSUER, OWNER, testApp, tokenFor, type TestApp } from "./helpers/app";
import { personCode } from "../src/core/mask";
import { line } from "./helpers/rows";

let app: TestApp;
const MCP_URL = "https://tally.test/mcp";
const IBAN = "FI00 1111 1111 1111 11";

const rpc = (method: string, params: unknown, headers: Record<string, string>) =>
  app.request(MCP_URL, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
/** The answer, whether it came as JSON or as one event. */
const answer = async (res: Response) => {
  const text = await res.text();
  return JSON.parse(/^data: (.*)$/m.exec(text)?.[1] ?? text).result;
};
const ask = async (name: string, args: Record<string, unknown> = {}, token = "t") => {
  const res = await rpc("tools/call", { name, arguments: args }, { authorization: `Bearer ${token}` });
  expect(res.status).toBe(200);
  const r = await answer(res);
  return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text);
};

let store: LedgerStore;
let ids: Map<string, string>;
beforeEach(async () => {
  app = await testApp({ settings: { MCP_URL } });
  vi.stubGlobal("fetch", async () => new Response("{}", { status: 500 }));
  store = app.store();
  await store.import([
    line("a", "2026-10-05", -40, { name: "Corner Foods", category: "Groceries" }),
    line("b", "2026-11-05", -90, { name: "Corner Foods", category: "Groceries" }),
    line("c", "2026-11-09", -120, { name: "Shoe Shop", category: "Shopping" }),
    line("d", "2026-11-20", 120, { name: "Shoe Shop refund", kind: "Spend", category: "Shopping" }),
    line("e", "2026-11-21", -55.5, { name: `To Liisa Esimerkki ${IBAN}`, category: "Other", notes: "call +358 40 123 4567, liisa@example.test" }),
  ]);
  ids = new Map((await store.rows.list()).map((r) => [r.name, r.id]));
});

const ledger = () => app.db("ledger", OWNER);

describe("who gets in", () => {
  it("is off until the server says where it is", async () => {
    delete app.settings.MCP_URL;
    expect((await rpc("tools/list", {}, { authorization: "Bearer t" })).status).toBe(404);
    expect((await app.request("https://tally.test/.well-known/oauth-protected-resource/mcp")).status).toBe(404);
  });

  it("without a token says where to sign in, and a browser's cookie is no token", async () => {
    for (const headers of [{}, { cookie: "session=owner" }] as Record<string, string>[]) {
      const res = await rpc("tools/list", {}, headers);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain('resource_metadata="https://tally.test/.well-known/oauth-protected-resource/mcp"');
    }
    const about = (await (await app.request("https://tally.test/.well-known/oauth-protected-resource/mcp")).json()) as any;
    expect(about).toMatchObject({ resource: MCP_URL, authorization_servers: [ISSUER] });
  });

  it("takes the token of an account the app's own check knows, and no other", async () => {
    expect((await ask("find_payments", { to: "2026-12-01" }, tokenFor("owner"))).found).toBe(5);
    expect((await rpc("tools/list", {}, { authorization: "Bearer nonsense" })).status).toBe(401);
  });

  it("an account sees its own tally only, and one without a tally gets none made", async () => {
    const bea = tokenFor("bea");
    expect((await ask("find_payments", { to: "2026-12-01" }, bea)).found).toBe(0);
    expect(await ask("history", { payment_id: ids.get("Shoe Shop") }, bea)).toEqual({ changes: [] });
    const before = [...app.dbs.keys()];
    expect((await rpc("tools/list", {}, { authorization: `Bearer ${tokenFor("new")}` })).status).toBe(403);
    expect([...app.dbs.keys()]).toEqual(before);
  });
});

describe("what it answers", () => {
  it("says which tools read and which change", async () => {
    const { tools } = await answer(await rpc("tools/list", {}, { authorization: "Bearer t" }));
    const names = (hints: object) => tools.filter((t: any) => Object.entries(hints).every(([k, v]) => t.annotations[k] === v)).map((t: any) => t.name);
    const proposes = ["change_payments", "split_payments", "answer_questions", "settle_person", "remember", "add_payment", "add_receipt", "check_balance"];
    expect(names({ readOnlyHint: true })).toEqual(["month_overview", "find_payments", "people", "to_do", "accounts", "net_worth", "subscriptions", "history", "setup", ...proposes]);
    expect(names({ readOnlyHint: false, destructiveHint: true, idempotentHint: true })).toEqual(["save_change", "undo"]);
  });

  it("a user who calls too often waits, others don't", async () => {
    const keys: string[] = [];
    app = await testApp({ settings: { MCP_URL }, mayCall: async (who) => (keys.push(who), who !== "token") });
    const res = await rpc("tools/list", {}, { authorization: "Bearer t" });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect((await rpc("tools/list", {}, { authorization: `Bearer ${tokenFor("owner")}` })).status).toBe(200);
    expect(keys).toEqual(["token", "owner"]);
  });

  it("every tool answers, and none changes anything", async () => {
    const all = () => ledger().query("select (select count(*) from facts) as f, (select count(*) from judgments) as j, (select count(*) from things) as t");
    const before = await all();
    for (const [name, args] of [["month_overview", {}], ["people", {}], ["to_do", {}], ["accounts", {}], ["net_worth", { from: "2026-11-01" }], ["subscriptions", {}], ["setup", {}], ["find_payments", {}], ["history", { month: "2026-11", since: "2026-01-01" }]] as const) expect(await ask(name, args), name).not.toHaveProperty("error");
    expect(await all()).toEqual(before);
  });

  it("two months: the difference by category, with the payments behind it", async () => {
    const r = await ask("month_overview", { month: "2026-11", compare_to: "2026-10" });
    expect(r.totals.spent).toBe(145.5);
    expect(r.compared_with.spent).toBe(40);
    expect(r.spent_difference).toBe(105.5);
    expect(r.differences.map((d: any) => [d.category, d.difference])).toEqual([["Other", 55.5], ["Groceries", 50]]);
    expect(r.differences[1].payments).toEqual({ "2026-11": [{ id: expect.any(String), date: "2026-11-05", name: "Corner Foods", cost: 90 }], "2026-10": [{ id: expect.any(String), date: "2026-10-05", name: "Corner Foods", cost: 40 }] });
  });

  it("a category paid back past 0 stays in the comparison, so the differences add up", async () => {
    await store.import([
      line("g", "2026-10-07", -30, { name: "City Transit", category: "Travel" }),
      line("h", "2026-10-20", 250, { name: "Airline refund", kind: "Spend", category: "Travel" }),
      line("i", "2026-10-22", 15, { name: "Old refund", kind: "Spend", category: "Nothing Else Here" }),
      line("j", "2026-11-23", -70, { name: "City Transit", category: "Travel" }),
    ]);
    const add = (list: any[], k: string) => list.reduce((s, x) => s + x[k], 0);
    const r = await ask("month_overview", { month: "2026-11", compare_to: "2026-10" });
    expect(r.differences.find((d: any) => d.category === "Travel")).toMatchObject({ "2026-10": -220, "2026-11": 70, difference: 290 });
    expect(add(r.differences, "difference")).toBeCloseTo(r.spent_difference, 2);
    const oct = await ask("month_overview", { month: "2026-10" });
    expect(oct.totals.spent).toBe(-195);
    expect(add(oct.by_category, "amount")).toBeCloseTo(-195, 2);
    expect(oct.totals.kept).toBe(195);
  });

  it("money that only moved is not called yours", async () => {
    await store.import([line("m", "2026-11-24", 150, { name: "From Rainy Day", kind: "Move", category: "Transfers", to: "Rainy Day" })]);
    const [p] = (await ask("find_payments", { text: "rainy" , to: "2026-12-01" })).payments;
    expect(p.moved).toBe("from Rainy Day");
    expect(p).not.toHaveProperty("yours");
  });

  it("net worth: what bank lines and balance checks changed adds up", async () => {
    await store.balances.addSnapshot({ account: "Everyday", date: "2026-10-31", balance: 1000, currency: "EUR", source: "manual", expected: null, gap: null, note: "" } as any);
    const r = await ask("net_worth", { from: "2026-11-01", to: "2026-11-30" });
    expect(r.start.worth).toBe(1000);
    expect(r.change).toBe(-145.5);
    expect(r.from_payments).toBe(-145.5);
    expect(r.biggest_days.map((d: any) => d.change)).toEqual(expect.arrayContaining([-120, 120, -90, -55.5]));
  });

  it("finds by amount and words, and counts what the list leaves out", async () => {
    const refund = await ask("find_payments", { amount: 120, to: "2026-12-01" });
    expect(refund.payments.map((p: any) => p.amount)).toEqual([120, -120]);
    expect(refund.spent).toBe(0);
    const foods = await ask("find_payments", { text: "corner", to: "2026-12-01", limit: 1 });
    expect(foods).toMatchObject({ found: 2, spent: 130, left_out: 1 });
    expect((await ask("find_payments", { from: "2026-12-02", to: "2026-12-01" })).error).toMatch(/after/);
  });

  it("many months, and many shops, in one call", async () => {
    const r = await ask("month_overview", { month: "2026-11", months: 12 });
    const [oct, nov] = await Promise.all(["2026-10", "2026-11"].map((month) => ask("month_overview", { month })));
    expect(r.months).toEqual([oct.totals, nov.totals]);
    for (const m of [oct, nov]) for (const c of m.by_category) expect(r.by_category[c.category][m.totals.month]).toBe(c.amount);
    expect((await ask("month_overview", { month: "2026-11", months: 3, compare_to: "2026-10" })).error).toMatch(/not both/);
    const found = await ask("find_payments", { text: ["corner", "SHOE"], to: "2026-12-01", sort: "biggest" });
    expect(found.payments.map((p: any) => Math.abs(p.amount))).toEqual([120, 120, 90, 40]);
    expect(found.spent_by_month).toEqual({ "2026-10": 40, "2026-11": 90 });
  });

  it("setup names the accounts, and the rules only when asked", async () => {
    const s = await ask("setup");
    expect(s.accounts).toContainEqual({ name: "Everyday", currency: "EUR" });
    expect(s).not.toHaveProperty("other_rules");
    expect(s).not.toHaveProperty("rules_by_shop");
    const all = await ask("setup", { rules: true });
    expect(all).toHaveProperty("other_rules");
    expect(all).toHaveProperty("rules_by_shop");
  });

  it("tells what was changed, from what, and by whom", async () => {
    const id = ids.get("Shoe Shop")!;
    await store.rows.update(id, { category: "Gifts" });
    const { changes } = await ask("history", { payment_id: id });
    expect(changes[0]).toMatchObject({ by: "the user", changed: expect.arrayContaining([{ what: "category", before: "Shopping", now: "Gifts" }]) });
  });

  it("a person's balance is the sum of the entries it lists", async () => {
    const p = await store.people.create({ name: "Robin", relation: "friend", aliases: [] });
    await store.debts.split(ids.get("Corner Foods")!, { people: [{ personId: p.id, weight: 1 }], myWeight: 1 } as any);
    const code = personCode(p.id);
    expect((await ask("people")).people.find((x: any) => x.name === code).latest).toEqual([expect.objectContaining({ name: "Corner Foods" })]);
    const all = await ask("people");
    const one = await ask("people", { person: "robin" });
    expect(all.people).toContainEqual(expect.objectContaining({ name: code, balance: one.balance }));
    expect(one.balance).toBeGreaterThan(0);
    expect(one.entries.reduce((s: number, e: any) => s + e.amount, 0)).toBeCloseTo(one.balance, 2);
    expect((await ask("people", { person: "nobody" })).error).toMatch(/Nobody/);
  });

  it("a month that was over: what came in late is told once, not again as changes", async () => {
    const r = await ask("history", { month: "2026-11", since: "2026-01-01" });
    expect(r.came_in_late).toMatchObject({ payments: 4, sum_of_amounts: -145.5, left_out: 0 });
    expect(Math.abs(r.came_in_late.list[0].amountHome)).toBe(120);
    expect(r.changes).toEqual([]);
  });

  it("says when each account's lines last came in", async () => {
    const { accounts } = await ask("accounts");
    expect(accounts.find((a: any) => a.name === "Everyday")).toMatchObject({ last_payment: "2026-11-21", bank_sync: null });
  });

  it("leaves out numbers, emails and phones, and has a code for a name", async () => {
    const p = await store.people.create({ name: "Liisa Esimerkki", relation: "friend" });
    const { payments } = await ask("find_payments", { text: "liisa", to: "2026-12-01" });
    expect(payments[0].name).toBe(`To ${personCode(p.id)} …1111`);
    expect(payments[0].notes).toBe("call [phone], [email]");
    expect(payments[0]).toMatchObject({ id: ids.get(`To Liisa Esimerkki ${IBAN}`)!.slice(0, 8), date: "2026-11-21", amount: -55.5 });
  });
});

describe("people are codes", () => {
  const WHO = "Veikko Salanimi";
  let code: string;
  beforeEach(async () => {
    app.settings.PERSON_PAGE = "https://tally.test/people/";
    app.settings.PAYMENT_PAGE = "https://tally.test/transactions?row=";
    const p = await store.people.create({ name: WHO, relation: "friend", aliases: ["SALANIMI VEIKKO"] });
    code = personCode(p.id);
    await store.import([
      line("p1", "2026-11-22", -25, { name: "To SALANIMI VEIKKO", bankType: "TRANSFER", notes: "for Veikko's cake" }),
      line("p2", "2026-11-23", -14, { name: "Transfer to Tuula Uusi", bankType: "TRANSFER", kind: "Move", category: "Transfers", to: "person" }),
    ]);
    await store.people.create({ name: "Kaveri", relation: "friend", aliases: ["zz"] });
    await store.import([line("p3", "2026-11-24", -5, { name: "zz(欧阳娜娜)", bankType: "转账", kind: "Move", category: "Transfers", to: "person" })]);
    await store.trips.create({ name: "Cabin with Veikko", start: "2026-11-01", end: "2026-11-03" } as any);
    await store.accounts.save({ name: "Veikko pot", ledger: true, balance: true });
    await store.debts.split(ids.get("Corner Foods")!, { people: [{ personId: p.id, weight: 1 }], myWeight: 1 } as any);
  });

  it("no tool lets a name out, whoever tally or only the bank knows", async () => {
    const all = [];
    for (const [name, args] of [["month_overview", { month: "2026-11", compare_to: "2026-10" }], ["people", {}], ["people", { person: WHO }], ["to_do", {}], ["accounts", {}], ["net_worth", { from: "2026-11-01" }], ["subscriptions", {}], ["setup", { rules: true }], ["find_payments", {}], ["history", { month: "2026-11", since: "2026-01-01" }], ["history", { payment_id: ids.get("Corner Foods") }], ["split_payments", { payment_ids: [ids.get("Shoe Shop")], with: [{ person: WHO, parts: 1 }], my_parts: 1, why: "Veikko said so" }]] as const) all.push(await ask(name, args));
    const text = JSON.stringify(all);
    expect(text).not.toMatch(/veikko|salanimi|tuula|uusi|欧阳/i);
    expect(text).toContain(`Cabin with ${code}`);
  });

  it("says where the user can see who it is", async () => {
    const r = await ask("people", { person: code });
    expect(r).toMatchObject({ name: code, who_is_who: { [code]: `https://tally.test/people/${code}` }, see_a_payment: "https://tally.test/transactions?row=<its id>" });
    expect(await ask("find_payments", { text: "corner" })).not.toHaveProperty("who_is_who");
  });

  it("a tool takes the code: to search, to split, in a text and as an account's name", async () => {
    expect((await ask("find_payments", { text: code, to: "2026-12-01" })).payments.map((p: any) => p.amount)).toEqual([-25]);
    expect((await ask("find_payments", { account: `${code} pot` })).error).toBeUndefined();
    const why = `lunch with ${code}`;
    const { proposal_id } = await ask("split_payments", { payment_ids: [ids.get("Shoe Shop")], with: [{ person: code, parts: 1 }], my_parts: 1, why });
    await ask("save_change", { proposal_id });
    expect((await store.debts.list()).filter((d) => d.txnId === ids.get("Shoe Shop"))).toHaveLength(1);
    const noted = await ask("change_payments", { changes: [{ payment_ids: [ids.get("Shoe Shop")], add_note: `a gift for ${code}` }], why });
    await ask("save_change", { proposal_id: noted.proposal_id });
    expect((await store.rows.get(ids.get("Shoe Shop")!))!.notes).toContain(`a gift for ${WHO}`);
    expect((await ask("check_balance", { account: `${code} pot`, balance: 5, why })).account).toBe(`${code} pot`);
    const twin = await store.people.create({ name: "Veke", relation: "friend" });
    await store.people.merge(twin.id, (await store.people.list()).find((p) => p.name === WHO)!.id);
    for (const c of [code, personCode(twin.id)]) expect((await ask("people", { person: c })).entries.length).toBeGreaterThan(0);
    expect((await ask("people", { person: "Person-BBBBBB" })).error).toBe("Nobody has the code Person-BBBBBB.");
  });
});

it("what is owed to a bank is told apart, and a bank nobody gave a number for is said to be left out", async () => {
  await store.tell({ rules: [{ id: "out", when: { direction: "out" }, then: { kind: "Spend", category: "Other" } }] });
  const bought = (importId: string, bank: string) => ({ importId, account: "Everyday", date: "2026-11-20", name: "Noodles", amount: -30, currency: "EUR", fee: 0, bankType: "", notes: `支付宝 · ${bank}信用卡(0000)` });
  await store.import([bought("o1", "浦发银行"), bought("o2", "建设银行")]);
  await store.run();
  const post = async (path: string, body: unknown) => {
    const res = await app.request(`https://tally.test/api${path}`, { method: "POST", headers: { authorization: "Bearer t", "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  };
  expect((await post("/balances/owed", { banks: [{ bank: "浦发银行", owed: 300 }], date: "2026-11-30" })).body.saved).toMatchObject([{ snapshot: { account: "浦发银行", balance: -300 }, missed: null }]);
  for (const bad of [{}, { banks: [] }, { banks: [{ bank: "浦发银行", owed: "300" }] }, { banks: [{ bank: "浦发银行", owed: 1 }], date: "2026-02-31" }]) expect((await post("/balances/owed", bad)).status).toBe(400);
  const r = await ask("accounts");
  expect(r.not_in_worth_yet).toEqual([{ name: "建设银行", currency: "EUR", owed_to_a_bank: true }]);
  expect(r.accounts.find((a: any) => a.name === "浦发银行")).toMatchObject({ balance: -300, owed_to_a_bank: true });
  const again = (await post("/balances/owed", { banks: [{ bank: "浦发银行", owed: 320, missed: { name: "Interest", category: "Fees" } }], date: "2026-12-10" })).body;
  expect((await store.rows.get(again.saved[0].missed))?.amountHome).toBe(-20);
  expect((await post("/balances/owed/undo", { saved: [{ snapshot: again.saved[0].snapshot, missed: ids.get("Shoe Shop") }] })).status).toBe(400);
  expect((await post("/balances/owed/undo", again)).body).toEqual({ removed: 1 });
  expect([await store.rows.get(again.saved[0].missed), (await ask("accounts")).accounts.find((a: any) => a.name === "浦发银行").balance]).toEqual([null, -300]);
  // An account without a balance, in the same call; one wrong name and nothing is saved.
  await store.accounts.save({ name: "Pot", ledger: true, balance: false });
  expect((await post("/balances/owed", { banks: [{ bank: "浦发银行", owed: 1 }], held: [{ account: "Nowhere", balance: 5 }] })).status).toBe(400);
  expect((await post("/balances/owed", { banks: [{ bank: "Pot", owed: 1 }] })).status).toBe(400);
  const held = (await post("/balances/owed", { banks: [], held: [{ account: "Pot", balance: 50 }] })).body;
  const balanceOf = async (name: string) => (await ask("accounts")).accounts.find((a: any) => a.name === name).balance;
  expect([await balanceOf("Pot"), await balanceOf("浦发银行")]).toEqual([50, -300]);
  expect((await post("/balances/owed/undo", held)).status).toBe(200);
  expect(await balanceOf("Pot")).toBeNull();
  const id = (await store.rows.list())[0]!.id;
  const { body } = await post("/balances/paid-to", { ids: [id], bank: "浦发银行" });
  expect((await app.request(`https://tally.test/api/places/${body.batch}`, { method: "DELETE", headers: { authorization: "Bearer t" } })).status).toBe(200);
  expect((await post("/balances/paid-to", { ids: [id], bank: "nobody" })).status).toBeGreaterThanOrEqual(400);
  expect((await post("/balances/paid-to", { ids: [], bank: null })).status).toBe(400);
});
