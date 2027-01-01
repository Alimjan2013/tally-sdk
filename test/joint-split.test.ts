/** Who put what into the joint account, for the two of them, and what it paid for. */
import { describe, expect, it } from "vitest";
import { home, importable, ME, PARTNER, US, type Line } from "./helpers/life";

const joint = (date: string, name: string, amount: number): Line => ({ account: "Joint", date: `2026-${date}`, name, amount });
const main = (date: string, name: string, amount: number): Line => ({ account: "Main", date: `2026-${date}`, name, amount });
const iPutIn = (date: string, amount: number) => [main(date, `To ${US}`, -amount), joint(date, `From ${ME}`, amount)];

async function live(...lines: Line[]) {
  const h = await home();
  await h.sync(importable(lines));
  const split = async () => {
    const { you, partner, unknown, other, spent } = await h.tally.people.joint();
    return { you, partner, unknown, other, spent };
  };
  return { ...h, split };
}
const IN = { you: 0, partner: 0, unknown: 0, other: 0, spent: 0 };

describe("the joint account's sums", () => {
  it("splits what was put in between the two, by month", async () => {
    const h = await live(...iPutIn("11-04", 50), joint("11-04", `From ${PARTNER}`, 60), joint("11-11", "Corner grocer", -80), joint("10-20", `From ${PARTNER}`, 100));
    const j = await h.tally.people.joint();
    expect(j.months).toEqual([
      { month: "2026-11", ...IN, you: 50, partner: 60, spent: 80 },
      { month: "2026-10", ...IN, partner: 100 },
    ]);
    expect([j.you, j.partner, j.spent, j.cards]).toEqual([50, 160, 80, []]);
  });

  it("leaves out what was sent by mistake, the partner's too, once days later and answered", async () => {
    const h = await live(...iPutIn("11-04", 50), ...iPutIn("11-10", 900), joint("11-10", `To ${ME}`, -900), main("11-10", `From ${US}`, 900), joint("11-12", `From ${PARTNER}`, 240), joint("11-14", `To ${PARTNER}`, -240));
    const [q] = (await h.tally.places.list()).returned;
    expect(await h.split()).toEqual({ ...IN, you: 50 });
    await h.tally.places.returned(q!.id, "mistake");
    expect(await h.split()).toEqual({ ...IN, you: 50 });
    await h.tally.places.returned(q!.id, "payback");
    expect(await h.split()).toEqual({ ...IN, you: 50, partner: 240, spent: 240 });
  });

  it("counts a shared purchase it paid back as spent, and takes a refund off", async () => {
    const h = await live(main("11-02", "Corner grocer", -30), joint("11-03", `To ${ME}`, -30), main("11-03", `From ${US}`, 30), joint("11-05", "Chair shop", -100), joint("11-09", "Chair shop", 100));
    expect(await h.split()).toEqual({ ...IN, spent: 30 });
  });

  it("leaves out a cost of only one of them, whoever put the money in", async () => {
    const h = await live(...iPutIn("11-26", 390), joint("11-27", "Gadget World", -390), joint("11-28", "Corner grocer", -40));
    const [q] = await h.tally.joint.questions();
    await h.tally.joint.answer(q!.id, "partner");
    // Lent to the partner, who paid it in and had it paid out: neither is for the two of them.
    expect(await h.split()).toEqual({ ...IN, spent: 40 });
    await h.tally.joint.answer(q!.id, "me");
    expect(await h.split()).toEqual({ ...IN, spent: 40 });
    await h.tally.joint.answer(q!.id, "shared");
    expect(await h.split()).toEqual({ ...IN, you: 390, spent: 430 });
  });

  it("and the other way round: the partner put it in for you", async () => {
    const h = await live(joint("12-10", `From ${PARTNER}`, 390), joint("12-11", "Gadget World", -390));
    const [q] = await h.tally.joint.questions();
    await h.tally.joint.answer(q!.id, "me");
    expect(await h.split()).toEqual(IN);
  });
});

describe("whose card it was", () => {
  const card = (n: string, date: string, amount: number) => joint(date, `Card top-up by *${n}`, amount);
  /** The bank lists a card payment a few days later. */
  const from = (date: string, amount: number) => main(date, `To ${ME}`, -amount);

  it("isn't yours because you put in the same yourself that day", async () => {
    const h = await live(...iPutIn("12-10", 700), card("4444", "12-10", 700));
    expect(await h.split()).toEqual({ ...IN, you: 700, unknown: 700 });
    expect((await h.tally.people.joint()).cards).toEqual([{ card: "*4444", count: 1, amount: 700, fromYou: 0, said: null, likely: "partner" }]);
  });

  it("is yours when its top-ups left your accounts, all of them", async () => {
    const h = await live(card("4444", "10-02", 600), from("10-05", 600), card("4444", "11-02", 350), from("11-03", 350), card("4444", "12-02", 20));
    expect(await h.split()).toEqual({ ...IN, you: 970 });
  });

  it("stays whose you said, and says when your accounts show something else", async () => {
    const h = await live(card("4444", "10-02", 600), from("10-05", 600), card("4444", "11-02", 350), from("11-03", 350), card("4444", "12-02", 120), from("12-02", 120));
    await h.tally.people.update(h.partner, { aliases: [PARTNER, "*4444"] });
    expect(await h.split()).toEqual({ ...IN, partner: 1070 });
    expect((await h.tally.people.joint()).cards).toEqual([{ card: "*4444", count: 3, amount: 1070, fromYou: 3, said: "partner", likely: "me" }]);
  });

  it("a top-up with no name and no card is yours when the same amount left your account that day, once", async () => {
    const h = await live(joint("10-15", "Open banking deposit", 640), joint("10-15", "Open banking deposit", 640), main("10-14", `To ${US}`, -640));
    expect(await h.split()).toEqual({ ...IN, you: 640, unknown: 640 });
  });
});
