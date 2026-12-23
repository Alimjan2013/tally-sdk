/** What an app needs to let someone correct a mistake: undo a change, read a split back, and set things up without guessing. */
import { describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { createTally, memoryStore } from "../src/index";
import { openPostgres, pgliteDb } from "../src/postgres";
import { csv, guessColumns } from "../src/sources/public";

async function start(share = 1) {
  const tally = createTally({ store: memoryStore(), today: () => "2026-12-22" });
  await tally.tell({ accounts: [{ name: "Main", share }], rules: [{ id: "out", when: { direction: "out" }, then: { kind: "Spend", category: "Food" } }] });
  const row = await tally.rows.add({ account: "Main", date: "2026-11-05", name: "Dinner", amount: -10 });
  await tally.run();
  const [a, b] = [await tally.people.create({ name: "Robin", aliases: ["Robin"] }), await tally.people.create({ name: "Liisa" })];
  return { tally, id: row.id, a: a.id, b: b.id };
}
const equal = (...ids: string[]) => ({ people: ids.map((personId) => ({ personId, weight: 1 })), myWeight: 1 });

describe("undo of rows.update", () => {
  it("takes the whole change back, the name too", async () => {
    const { tally, id } = await start();
    const before = await tally.rows.get(id);
    const { batch } = await tally.rows.update(id, { name: "Pizza", kind: "Spend", category: "Fun", notes: "with Robin", share: 0.5 });
    expect(await tally.rows.get(id)).toMatchObject({ name: "Pizza", category: "Fun", notes: "with Robin", share: 0.5 });
    await tally.undo(batch);
    expect(await tally.rows.get(id)).toEqual(before);
    const named = await tally.rows.update(id, { name: "Pizza" });
    await tally.undo(named.batch);
    expect(await tally.rows.get(id)).toEqual(before);
  });

  it("an answer taken off with needsReview leaves the name given with it, and a later one", async () => {
    const { tally, id } = await start();
    await tally.rows.update(id, { name: "Pizza", notes: "first", category: "Fun" });
    await tally.rows.update(id, { notes: "second" });
    expect(await tally.rows.update(id, { needsReview: true })).toMatchObject({ name: "Pizza", notes: "second", category: "Food", needsReview: true });
  });

  it("undoing 'back to review' keeps the name, notes and share too", async () => {
    const { tally, id } = await start();
    await tally.rows.update(id, { name: "Pizza", notes: "first", share: 0.5, category: "Fun" });
    const { batch } = await tally.rows.update(id, { needsReview: true });
    await tally.undo(batch);
    expect(await tally.rows.get(id)).toMatchObject({ name: "Pizza", notes: "first", share: 0.5 });
  });

  it("is refused while a split rests on it", async () => {
    const { tally, id, a } = await start();
    const answer = await tally.rows.update(id, { kind: "Earn", name: "Pizza" });
    const back = await tally.rows.update(id, { kind: "Spend", category: "Fun" });
    const half = await tally.rows.update(id, { share: 0.5 });
    const named = await tally.rows.update(id, { name: "Dinner out" });
    await tally.debts.split(id, equal(a));
    for (const { batch } of [half, back]) await expect(tally.undo(batch)).rejects.toThrow("split with Robin");
    await expect(tally.rows.update(id, { needsReview: true })).rejects.toThrow("split with Robin");
    // What the split does not rest on can go: a name, and an answer that a later one replaced.
    await tally.undo(named.batch);
    await tally.undo(answer.batch);
    expect(await tally.rows.get(id)).toMatchObject({ kind: "Spend", share: 0.5 });
    await tally.debts.split(id, { people: [], myWeight: 1 });
    await tally.undo(back.batch);
  });

  it("a payment you only renamed is still looked at as a repayment", async () => {
    const { tally, id, a } = await start();
    await tally.debts.split(id, equal(a));
    const day = new Date().toISOString().slice(0, 10);
    const back = await tally.rows.add({ account: "Main", date: day, name: "Robin", amount: 5 });
    await tally.rows.update(back.id, { notes: "for the dinner" });
    expect((await tally.run()).settle).toMatchObject({ settled: 1 });
  });
});

describe("what run() changed", () => {
  const day = new Date().toISOString().slice(0, 10);
  async function waiting() {
    const tally = createTally({ store: memoryStore() });
    await tally.tell({ accounts: [{ name: "Main" }, { name: "Savings" }], rules: [{ id: "own", when: { name: "own transfer" }, then: { kind: "Move" } }, { id: "out", when: { direction: "out" }, then: { kind: "Spend", category: "@merchant", review: "noCategory" } }] });
    const ids: string[] = [];
    for (const name of ["Kiosk", "Kiosk", "Market"]) ids.push((await tally.rows.add({ account: "Main", date: day, name, amount: -3 })).id);
    return { tally, ids, first: await tally.run() };
  }

  it("lists what a new rule filed, to undo in one go; a guess that still waits is not in it", async () => {
    const { tally, ids, first } = await waiting();
    expect(first.changed).toEqual([]);
    const before = await tally.rows.list();
    const rule = await tally.rules.save({ merchant: "kiosk", kind: "Spend", category: "Snacks", share: null });
    const { changed } = await tally.run();
    expect(changed.map((c) => [c.id, c.step]).sort()).toEqual(ids.slice(0, 2).map((id) => [id, "rule"]).sort());
    expect((await tally.run()).changed).toEqual([]);
    await tally.rules.delete(rule.id);
    await tally.undo(changed.map((c) => c.batch));
    expect(await tally.rows.list()).toEqual(before);
    expect((await tally.run()).changed).toEqual([]);
  });

  it("undoing all of it takes a transfer apart", async () => {
    const { tally } = await waiting();
    const a = await tally.rows.add({ account: "Main", date: day, name: "Own transfer", amount: -50 });
    const b = await tally.rows.add({ account: "Savings", date: day, name: "Own transfer", amount: 50 });
    const { changed } = await tally.run();
    expect(changed.some((c) => c.step === "transfer")).toBe(true);
    expect(new Set(changed.map((c) => c.id))).toEqual(new Set([a.id, b.id]));
    await tally.undo(changed.map((c) => c.batch));
    for (const id of [a.id, b.id]) expect(await tally.rows.get(id)).toMatchObject({ kind: null, matched: false });
  });

  it("has a payment that only got a receipt, and takes the receipt off again", async () => {
    const { tally } = await waiting();
    const row = await tally.rows.add({ account: "Main", date: day, name: "LIDL HELSINKI", amount: -21.37 });
    await tally.run();
    await tally.receipts.save({ date: day, ledgerRow: null, replace: false, store: "Lidl", total: 21.37, items: [{ item: "Milk", price: 21.37, discount: false, subCategory: "Dairy" }] });
    const { changed } = await tally.run();
    expect(changed).toMatchObject([{ id: row.id, step: "receipt" }]);
    expect((await tally.receipts.ofRow(row.id)).items).toHaveLength(1);
    await tally.undo(changed.map((c) => c.batch));
    expect((await tally.receipts.ofRow(row.id)).items).toHaveLength(0);
  });

  it("leaves out money in that a rule files but still asks about", async () => {
    const { tally } = await waiting();
    await tally.tell({ rules: [{ id: "in", when: { direction: "in" }, then: { kind: "Earn", review: true } }] });
    const pay = await tally.rows.add({ account: "Main", date: day, name: "Someone", amount: 5 });
    const { changed } = await tally.run();
    expect(await tally.rows.get(pay.id)).toMatchObject({ kind: "Earn", needsReview: true });
    expect(changed).toEqual([]);
  });

  it("a repayment goes back with its debt", async () => {
    const { tally, id, a } = await start();
    await tally.debts.split(id, equal(a));
    const back = await tally.rows.add({ account: "Main", date: day, name: "Robin", amount: 5 });
    const mine = (await tally.run()).changed.filter((c) => c.id === back.id);
    expect(mine.map((c) => c.step)).toContain("settle");
    expect((await tally.debts.balances())[0]!.owes).toBe(0);
    await tally.undo(mine.map((c) => c.batch));
    expect((await tally.debts.balances())[0]!.owes).toBe(5);
  });

  it("changes undone together are judged together", async () => {
    const { tally, id, a } = await start();
    await tally.rows.update(id, { share: 0.5 });
    const x = await tally.rows.update(id, { share: 0.4 });
    const y = await tally.rows.update(id, { share: 0.5 });
    await tally.debts.split(id, equal(a));
    await expect(tally.undo(y.batch)).rejects.toThrow("split with Robin");
    await tally.undo([x.batch, y.batch]);
    expect((await tally.rows.get(id))!.share).toBe(0.5);
  });
});

describe("a split", () => {
  it.each([1, 0.5])("reads back as it was made, on an account that is %s yours", async (share) => {
    const { tally, id, a, b } = await start(share);
    expect(await tally.debts.splitOf(id)).toBeNull();
    for (const s of [equal(a), equal(a, b), { people: [{ personId: a, weight: 2 }, { personId: b, weight: 0.5 }], myWeight: 1.5 }, { people: [{ personId: a, weight: 1 }], myWeight: 0 }]) {
      const { parts } = await tally.debts.split(id, s);
      const read = (await tally.debts.splitOf(id))!;
      expect(read.people).toEqual(parts);
      expect(read.myWeight).toBe(s.myWeight);
      // On an account that is half yours, half of what the others leave is.
      expect(read.mine).toBeCloseTo((10 - parts.reduce((x, p) => x + p.amount, 0)) * share, 1);
    }
  });

  it("`before` puts back the split, or the share, the row had", async () => {
    const { tally, id, a, b } = await start();
    await tally.rows.update(id, { share: 0.3 });
    const first = await tally.debts.split(id, equal(a));
    const second = await tally.debts.split(id, equal(a, b));
    await tally.debts.split(id, second.before);
    expect((await tally.debts.balances()).map((x) => [x.name, x.owes])).toEqual([["Robin", 5]]);
    await tally.debts.split(id, first.before);
    expect(await tally.debts.balances()).toEqual([]);
    expect((await tally.rows.get(id))!.share).toBe(0.3);
    await expect(tally.debts.split(id, { people: [], myWeight: 1, share: 7 })).rejects.toThrow("share");
  });

  it("reads back the same after the account's share changed", async () => {
    const { tally, id, a, b } = await start();
    await tally.debts.split(id, equal(a, b));
    await tally.tell({ accounts: [{ name: "Main", share: 0.5 }] });
    expect(await tally.debts.splitOf(id)).toMatchObject({ myWeight: 1, mine: 3.34 });
  });

  it("taking one of two friends off leaves an exact half", async () => {
    const { tally, id, a, b } = await start();
    await tally.debts.split(id, equal(a, b));
    await tally.debts.remove((await tally.debts.list()).find((d) => d.personId === b)!.id);
    expect((await tally.debts.balances()).map((x) => x.owes)).toEqual([5]);
  });
});

describe("a balance", () => {
  it("needs only the account and the amount, and says what was expected the next time", async () => {
    const { tally } = await start();
    expect(await tally.balances.addSnapshot({ account: "Main", date: "2026-11-01", balance: 100 })).toMatchObject({ currency: "EUR", source: "Manual", expected: null, gap: null });
    const noRates = (async () => Response.json({ rates: {} })) as unknown as typeof fetch;
    expect((await tally.balances.summary(undefined, noRates)).summary.accounts).toMatchObject([{ account: "Main", balance: 90 }]);
    expect(await tally.balances.addSnapshot({ account: "Main", balance: 85 })).toMatchObject({ date: "2026-12-22", expected: 90, gap: -5 });
    await expect(tally.balances.addSnapshot({ account: "Nope", balance: 1 })).rejects.toThrow('Unknown account "Nope"');
    await expect(tally.balances.addSnapshot({ account: "Main", balance: NaN })).rejects.toThrow("balance");
  });
});

it("two people can't have one name; a person can keep or change the writing of their own", async () => {
  const { tally, a, b } = await start();
  await expect(tally.people.create({ name: " robin " })).rejects.toThrow("already someone called Robin");
  await expect(tally.people.update(b, { name: "Robin" })).rejects.toThrow("already someone called Robin");
  expect((await tally.people.update(a, { name: "ROBIN" })).name).toBe("ROBIN");
});

it("a month that isn't one is refused; one with no rows is undefined", async () => {
  const { tally } = await start();
  await expect(tally.report("nov")).rejects.toThrow('"nov" is not a month');
  expect(await tally.report("2020-01")).toBeUndefined();
});

it("migrate: false only checks the schema", async () => {
  const pg = new PGlite();
  const db = pgliteDb(pg);
  await expect(openPostgres(db, undefined, { migrate: false })).rejects.toThrow("no tally schema yet");
  await openPostgres(db);
  await openPostgres(db, undefined, { migrate: false });
  // tally's own database still lists the migrations that 0000_schema replaced.
  await pg.query("insert into schema_migrations (version) values ('0008_users'), ('0018_category_answers')");
  await openPostgres(db, undefined, { migrate: false });
  await pg.query("insert into schema_migrations (version) values ('0009_later'), ('9999_later')");
  await expect(openPostgres(db, undefined, { migrate: false })).rejects.toThrow("newer than this tally-sdk (it has 0009_later, 9999_later)");
  await pg.query("delete from schema_migrations where version = '0008_one_person_per_row'");
  await expect(openPostgres(db, undefined, { migrate: false })).rejects.toThrow("older than this tally-sdk");
}, 30_000);

describe("guessColumns", () => {
  it("finds the columns, the date order and the decimal mark, ready for csv", () => {
    const text = '\uFEFFValue date;"Booking date";Counterparty;Message;Amount;Currency\n13.11.2026;12.11.2026;Kiosk;Hi;-1.234,50;EUR\n';
    const { columns, guess, unsure } = guessColumns(text);
    expect(columns).toEqual(["Value date", "Booking date", "Counterparty", "Message", "Amount", "Currency"]);
    expect(guess).toMatchObject({ date: "Booking date", amount: "Amount", text: "Counterparty", notes: "Message", currency: "Currency", decimal: ",", delimiter: ";" });
    expect(unsure).toEqual([]);
    expect(guessColumns("Date,Amount,Text\n03/04/2026,-1,Kiosk\n").unsure).toEqual(["dateOrder"]);
    expect(csv(text, { ...guess, account: "Main" })).toMatchObject([{ date: "2026-11-12", amount: -1234.5, name: "Kiosk", notes: "Hi" }]);
  });

  it("reads money in and out in two columns, and months first", () => {
    const text = "Date,Description,Debit,Credit,Balance\n11/05/2026,Kiosk,4.50,,95.50\n11/25/2026,Pay,,100.00,195.50\n";
    const { guess, unsure } = guessColumns(text);
    expect(unsure).toEqual([]);
    expect(csv(text, { ...guess, account: "Main" }).map((r) => [r.date, r.amount])).toEqual([["2026-11-05", -4.5], ["2026-11-25", 100]]);
  });

  it("is not sure of an amount that is never negative", () => {
    expect(guessColumns("Date,Name,Debit/credit,Amount\n2026-11-05,Kiosk,Debit,4.50\n").unsure).toEqual(["amount"]);
  });

  it("says what it could not find", () => {
    expect(guessColumns("a,b\n1,2\n")).toMatchObject({ columns: ["a", "b"], unsure: ["date", "amount", "text"] });
    expect(guessColumns("")).toMatchObject({ columns: [] });
  });
});
