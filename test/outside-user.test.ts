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

describe("things written down by hand", () => {
  it("a trip needs a name and days that exist, in order, also when only one of them changes", async () => {
    const { trips } = await start();
    await expect(trips.create({ start: "2026-11-01" })).rejects.toThrow(/name/);
    await expect(trips.create({ name: "Lisbon", start: "2026-13-40" })).rejects.toThrow(/start/);
    const trip = await trips.create({ name: "Lisbon", start: "2026-11-20", end: "2026-11-23" });
    await expect(trips.update(trip.id, { end: "2026-11-19" })).rejects.toThrow(/end/);
    await expect(trips.tag(trip.id, ["nope"])).rejects.toThrow("No such row.");
  });

  it("splitting a whole trip says what each cost had, so it can be put back", async () => {
    const tally = await start();
    await tally.import([line, { ...line, importId: "x2", name: "Boat" }]);
    await tally.run();
    const [a, b] = await tally.rows.list();
    const { id: personId } = await tally.people.create({ name: "Robin" });
    await tally.debts.split(a!.id, { people: [{ personId, weight: 3 }], myWeight: 1 });
    const trip = await tally.trips.create({ name: "Lisbon" });
    await tally.trips.tag(trip.id, [a!.id, b!.id]);
    const { before } = await tally.trips.split(trip.id, { people: [{ personId, weight: 1 }], myWeight: 1 });
    expect((await tally.debts.balances())[0]!.owes).toBe(12);
    for (const { id, split } of before) await tally.debts.split(id, split);
    expect([(await tally.debts.splitOf(a!.id))?.mine, await tally.debts.splitOf(b!.id)]).toEqual([3, null]);
  });

  it("an IOU needs an amount and someone who is there", async () => {
    const tally = await start();
    const { id } = await tally.people.create({ name: "Robin" });
    for (const amount of [NaN, 0]) await expect(tally.debts.add(id, amount, "tickets")).rejects.toThrow(/amount/);
    await expect(tally.debts.add("nobody", 10, "tickets")).rejects.toThrow("No such person.");
  });

  it("a split names each person once", async () => {
    const tally = await start();
    await tally.import([line]);
    await tally.run();
    const { id: personId } = await tally.people.create({ name: "Robin" });
    const people = [{ personId, weight: 1 }, { personId, weight: 1 }];
    await expect(tally.debts.split((await tally.rows.list())[0]!.id, { people, myWeight: 1 })).rejects.toThrow(/twice/);
  });

  it("a receipt on a payment that isn't there is refused, not lost, and so are prices and dates that aren't any", async () => {
    const { receipts } = await start();
    const receipt = { date: "2026-11-05", items: [{ item: "Milk", price: 2 }] };
    await expect(receipts.save({ ...receipt, ledgerRow: crypto.randomUUID() })).rejects.toThrow("No such payment.");
    await expect(receipts.save({ ...receipt, date: "5.11." })).rejects.toThrow(/date/);
    await expect(receipts.save({ ...receipt, items: [{ item: "Milk", price: NaN }] })).rejects.toThrow(/Milk/);
    expect(await receipts.waiting()).toEqual([]);
  });
});

describe("subscriptions", () => {
  it("one that got dearer is still there, with its new price and what it costs a year", async () => {
    const tally = await start();
    const paid = (month: string, amount: number) => ({ ...line, importId: `s${month}`, date: `2026-${month}-05`, name: "Streambox", amount: -amount });
    await tally.import([paid("09", 10), paid("10", 10), paid("11", 10)]);
    await tally.run();
    await tally.import([paid("12", 13)]);
    await tally.run();
    const [found] = await tally.recurring.list();
    expect(found).toMatchObject({ name: "Streambox", amount: 13 });
    const summary = await tally.recurring.summary();
    expect(summary).toMatchObject({ monthlyTotal: 13, yearlyTotal: 156, priceChanges: [{ from: 10, to: 13, date: "2026-12-05" }] });
    await expect(tally.recurring.set(found!.id, { status: "gone" as "active" })).rejects.toThrow(/status/);
  });

  describe("once a year", () => {
    const paid = (date: string, amount = 60, name = "Domain Registry") => ({ ...line, importId: `y${name}${date}`, date, name, amount: -amount });
    const found = async (...lines: ReturnType<typeof paid>[]) => {
      const tally = await start();
      await tally.import(lines);
      await tally.run();
      return { tally, list: await tally.recurring.list() };
    };

    it("is found from the second payment, and costs a twelfth of it a month", async () => {
      const { tally, list } = await found(paid("2025-12-10"), paid("2026-12-11"));
      expect(list).toMatchObject([{ name: "Domain Registry", every: "year", amount: 60, nextDate: "2027-12-11" }]);
      const summary = await tally.recurring.summary();
      expect(summary).toMatchObject({ monthlyTotal: 5, yearlyTotal: 60, upcoming: [], items: [{ every: "year", charge: 60, monthly: 5, yearly: 60, quiet: false }] });
    });

    it("the coming one is expected at its full price", async () => {
      const { tally } = await found(paid("2024-01-10"), paid("2025-01-10"), paid("2026-01-10"), paid("2026-12-20", 5, "Cafe"));
      expect((await tally.recurring.summary()).upcoming).toMatchObject([{ date: "2027-01-10", amount: 60 }]);
    });

    it("one with a new price stays", async () => {
      const { tally, list } = await found(paid("2024-12-10"), paid("2025-12-10"), paid("2026-12-10", 75));
      expect(list).toMatchObject([{ every: "year", amount: 75 }]);
      expect(await tally.recurring.summary()).toMatchObject({ yearlyTotal: 75, priceChanges: [{ from: 60, to: 75 }] });
    });

    it("is quiet once it is a month late, and gone from the totals", async () => {
      const { tally } = await found(paid("2024-10-10"), paid("2025-10-10"));
      const [it] = await tally.recurring.list();
      expect(it).toMatchObject({ every: "year" });
      await tally.import([paid("2026-12-20", 5, "Cafe")]);
      expect(await tally.recurring.summary()).toMatchObject({ yearlyTotal: 0, upcoming: [], quiet: [{ name: "Domain Registry", nextDate: null }] });
    });

    it("a small extra bought there doesn't take its place or end it", async () => {
      const { tally } = await found(paid("2024-06-10"), paid("2025-06-10"));
      await tally.import([paid("2025-09-01", 8)]);
      await tally.run();
      expect(await tally.recurring.summary()).toMatchObject({ items: [{ charge: 60, lastDate: "2025-06-10", quiet: true, priceChanges: [] }] });
      await tally.import([paid("2026-06-11", 66)]);
      await tally.run();
      expect(await tally.recurring.summary()).toMatchObject({ items: [{ charge: 66, nextDate: "2027-06-11", quiet: false }] });
      expect(await tally.recurring.list()).toMatchObject([{ amount: 66, nextDate: "2027-06-11" }]);
    });

    it("a monthly payment to a shop that also took a big one twice stays monthly", async () => {
      const months = Array.from({ length: 11 }, (_, i) => `2026-${String(i + 1).padStart(2, "0")}-05`);
      const { tally, list } = await found(paid("2025-11-20"), ...months.map((d) => paid(d, 10)));
      expect(list).toMatchObject([{ every: "month", amount: 10 }]);
      await tally.import([paid("2026-11-20")]);
      await tally.run();
      await tally.import([paid("2026-12-05", 10)]);
      await tally.run();
      expect(await tally.recurring.list()).toMatchObject([{ every: "month", amount: 10 }]);
    });

    it("a shop you also pay in between, or a visit at another price, is no yearly payment", async () => {
      expect((await found(paid("2025-12-10"), paid("2026-05-02"), paid("2026-12-10"))).list).toEqual([]);
      expect((await found(paid("2025-12-10"), paid("2026-12-10", 73))).list).toEqual([]);
      expect((await found(paid("2026-12-10"))).list).toEqual([]);
    });
  });
});
