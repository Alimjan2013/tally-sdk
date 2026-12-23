/** What a new app on the SDK ran into: bad input is refused or reported, never stored or dropped quietly. */
import { describe, expect, it } from "vitest";
import { validateAccount, type AccountDef } from "../src/core/accounts";
import { createTally, memoryStore } from "../src/index";
import { csv, detectSource } from "../src/sources/public";

const cols = { account: "Main", date: "Date", amount: "Amount", text: "Text" };
const line = { importId: "x1", account: "Main", date: "2026-11-05", name: "Lunch", amount: -12, currency: "", fee: 0, bankType: "" };

async function start() {
  const tally = createTally({ store: memoryStore(), today: () => "2026-12-22" });
  await tally.tell({ accounts: [{ name: "Main" }], rules: [{ id: "out", when: { direction: "out" }, then: { kind: "Spend", category: "Food" } }] });
  return tally;
}

describe("a file", () => {
  const text = "Date,Amount,Text\n05.11.2026,-1,Kiosk\n2026-11-06,x,Kiosk\n2026-11-07,-3,Kiosk\n";

  it("throws on lines it can't read, saying which and why", () => {
    expect(() => csv(text, cols)).toThrow(/can't read 2 of 3 lines.*Line 1: date "05\.11\.2026".*Line 2: amount "x"/);
  });

  it("leaves them out when you ask to hear about them", () => {
    const unread: number[] = [];
    expect(csv(text, { ...cols, onUnread: (u) => unread.push(u.row) })).toHaveLength(1);
    expect(unread).toEqual([1, 2]);
  });

  it("with everyday column names is no bank's own", () => {
    expect(detectSource("a.csv", "Date;Amount;Description\n05.11.2026;-4,50;Kiosk\n")).toBeNull();
    expect(detectSource("a.csv", "Date,Amount,Description\n2026-11-05,-4.50,Kiosk\n")).toBeNull();
    expect(detectSource("a.csv", "Kirjauspäivä,Saaja,Summa\n05.11.2026,Kiosk,-4.50\n")?.id).toBe("spankki");
  });
});

describe("a line or a change", () => {
  it("with no id, a date that isn't one or no amount is left out and reported; the good ones come in", async () => {
    const tally = await start();
    const { importId: _, ...noId } = line;
    const r = await tally.import([noId as typeof line, { ...line, importId: "a", date: "2026-02-30" }, { ...line, importId: "b", amount: NaN }, line]);
    expect(r).toMatchObject({ created: 1, skipped: 0, errors: [] });
    expect(r.unread).toHaveLength(3);
  });

  it("is refused when the kind or share makes no sense, and a field left undefined is left alone", async () => {
    const tally = await start();
    await tally.import([line]);
    await tally.run();
    const [row] = await tally.rows.list();
    for (const share of [7, NaN]) await expect(tally.rows.update(row!.id, { share })).rejects.toThrow(/share/);
    await expect(tally.rows.update(row!.id, { kind: "Nope" as "Spend" })).rejects.toThrow(/kind/);
    expect(await tally.rows.update(row!.id, { category: undefined, name: "Soup" })).toMatchObject({ category: "Food", name: "Soup" });
  });

  it("can't be split with someone who isn't there", async () => {
    const tally = await start();
    await tally.import([line]);
    await tally.run();
    const [row] = await tally.rows.list();
    await expect(tally.debts.split(row!.id, { people: [{ personId: "nobody", weight: 1 }], myWeight: 1 })).rejects.toThrow("No such person.");
  });
});

describe("an account", () => {
  it("told or saved again keeps what you leave out, and its place", async () => {
    const tally = await start();
    await tally.tell({ accounts: [{ name: "Shared", share: 0.5, balance: true, source: "manual" }] });
    await tally.tell({ accounts: [{ name: "Shared", note: "with a flatmate" }] });
    await tally.accounts.save({ name: "Shared", hint: "blue card" });
    expect((await tally.accounts.list()).map((a) => a.name)).toEqual(["Main", "Shared"]);
    expect((await tally.accounts.list())[1]).toMatchObject({ share: 0.5, balance: true, source: "manual", note: "with a flatmate", hint: "blue card" });
  });

  it("saved whole, as the Worker's route does, can lose its pockets and balance account", async () => {
    const tally = await start();
    await tally.accounts.save(validateAccount({ name: "Card", pockets: ["Trips"], balanceAs: "Main" }) as AccountDef);
    expect((await tally.accounts.list()).find((a) => a.name === "Card")).toMatchObject({ pockets: ["Trips"], balanceAs: "Main" });
    await tally.accounts.save(validateAccount({ name: "Card" }) as AccountDef);
    const card = (await tally.accounts.list()).find((a) => a.name === "Card")!;
    expect([card.pockets, card.balanceAs]).toEqual([undefined, undefined]);
  });

  it("saved with only a name counts in full", async () => {
    const tally = await start();
    await tally.accounts.save({ name: "Cash" });
    await tally.import([{ ...line, account: "Cash" }]);
    await tally.run();
    expect((await tally.report("2026-11"))!.spending).toBe(12);
  });
});

it("the home currency can't change once lines are counted in it", async () => {
  const tally = await start();
  await tally.tell({ currency: "SEK" });
  await tally.import([line]);
  await tally.tell({ currency: "SEK" });
  await expect(tally.tell({ currency: "EUR" })).rejects.toThrow(/SEK/);
});
