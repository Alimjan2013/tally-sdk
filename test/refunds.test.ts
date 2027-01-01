/** What a shop gave back: asked when nothing it can be of is in the books, and split when what it is of was. */
import { expect, it } from "vitest";
import { home, importable, ME, PARTNER, sums, US, type Account, type Line } from "./helpers/life";

const on = (account: Account, day: number, name: string, amount: number): Line => ({ account, date: `2026-11-${String(day).padStart(2, "0")}`, name, amount, id: `${account}${day}${name}` });
const waiting = async (h: Awaited<ReturnType<typeof home>>) => (await h.tally.rows.list()).filter((r) => r.needsReview);

it("stops asking when the purchase arrives after all", async () => {
  const h = await home();
  await h.sync(importable([on("Main", 12, "Chair shop", 80)]));
  expect(await waiting(h)).toHaveLength(1);
  await h.sync(importable([on("Main", 3, "Chair shop", -80)]));
  expect(await waiting(h)).toHaveLength(0);
  expect((await sums(h.tally)).spent).toBe(0);
});

it("asks once: your answer stays, and takes it off what you spent", async () => {
  const h = await home();
  await h.sync(importable([on("Main", 12, "Chair shop", 80)]));
  const [row] = await waiting(h);
  await h.tally.rows.update(row!.id, { kind: "Spend", category: "Shopping", needsReview: false });
  await h.sync(importable([on("Main", 12, "Chair shop", 80), on("Main", 20, "Side cafe", -5)]));
  expect(await waiting(h)).toHaveLength(0);
  expect((await sums(h.tally)).spent).toBe(-75);
});

it("reads the same purchase in another currency, whatever the rate did", async () => {
  const h = await home();
  const usd = (l: Line, amount: number) => ({ ...importable([l])[0]!, amount, currency: "USD", amountHome: l.amount });
  await h.sync([usd(on("Main", 3, "Chair shop", -92), -100), usd(on("Main", 20, "Chair shop", 95), 100)]);
  expect(await waiting(h)).toHaveLength(0);
  expect((await sums(h.tally)).spent).toBe(-3);
});

it("leaves every way of filling the joint account alone", async () => {
  const h = await home();
  await h.sync(importable([on("Main", 1, "Apple", -900), on("Joint", 3, "Apple Pay deposit by *0000", 200), on("Joint", 4, "Open banking deposit", 300), on("Joint", 5, `From ${PARTNER}`, 400), on("Main", 6, `To ${US}`, -500), on("Joint", 6, `From ${ME}`, 500)]));
  expect((await waiting(h)).map((r) => r.name)).toEqual(["Apple"]);
});

it("follows a split you change or take off later", async () => {
  const h = await home();
  const lines = importable([on("Main", 3, "Side cafe", -90), on("Main", 12, "Side cafe", 90)]);
  await h.sync(lines);
  const cost = (await h.tally.rows.list()).find((r) => r.amountHome === -90)!.id;
  const owes = async () => (await h.tally.debts.balances()).map((b) => b.owes).filter(Boolean);
  for (const people of [[{ personId: h.friend, weight: 1 }], [{ personId: h.friend, weight: 2 }], [{ personId: h.friend, weight: 1 }, { personId: h.partner, weight: 1 }], []]) {
    await h.tally.debts.split(cost, { people, myWeight: 1 });
    await h.sync([]);
    expect([(await sums(h.tally)).spent, await owes()]).toEqual([0, []]);
  }
});
