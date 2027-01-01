/**
 * Things that happen in life, each whole, in part and days later, and what they should come to. All made up.
 * `gap`: tally gets it wrong today and `comes` is the rule proposed for it. Such a test fails once tally gets it
 * right (take the mark off), or when another rule is chosen (change `comes`).
 *
 * Every situation is lived through twice, all at once and day by day, and has to come to the same.
 */
import { describe, expect, it } from "vitest";
import type { Returned } from "../src/core/places/returned";
import { FRIEND, home, importable, ME, PARTNER, sums, US, type Account, type Line } from "./helpers/life";

type Sums = Partial<Awaited<ReturnType<typeof sums>>>;
type Home = Awaited<ReturnType<typeof home>>;
interface Situation {
  what: string;
  lines: Line[];
  /** What is not 0 in the end. */
  comes: Sums;
  /** What you say about the first payment, before the later ones arrive. */
  say?: (h: Home, id: string) => Promise<unknown>;
  /** What you say about the last payment, at the end. */
  then?: (h: Home, id: string) => Promise<unknown>;
  /** What the friend owes in the end (below 0: you owe them). */
  owes?: number;
  /** How often tally asks why money came back. */
  asks?: number;
  /** Your answer to that; `comes` is what counts after it. */
  answer?: Returned;
  gap?: true;
}

const on = (account: Account, day: number, name: string, amount: number): Line => ({ account, date: `2026-11-${String(day).padStart(2, "0")}`, name, amount });
const toJoint = (day: number, a: number) => [on("Main", day, `To ${US}`, -a), on("Joint", day, `From ${ME}`, a)];
const fromJoint = (day: number, a: number) => [on("Joint", day, `To ${ME}`, -a), on("Main", day, `From ${US}`, a)];
const toSpare = (day: number, a: number) => [on("Main", day, `To ${ME}`, -a), on("Spare", day, `From ${ME}`, a)];
const fromSpare = (day: number, a: number) => [on("Spare", day, `To ${ME}`, -a), on("Main", day, `From ${ME}`, a)];
const toFriend = (day: number, a: number) => on("Main", day, `To ${FRIEND}`, -a);
const fromFriend = (day: number, a: number) => on("Main", day, `From ${FRIEND}`, a);

const withFriend = (h: Home, id: string) => h.tally.debts.assign(id, h.friend);
const halves = (h: Home, id: string) => h.tally.debts.split(id, { people: [{ personId: h.friend, weight: 1 }], myWeight: 1 });

const LIFE: Record<string, Situation[]> = {
  "sent to the wrong account of your own": [
    { what: "and back the same day", lines: [...toSpare(3, 400), ...fromSpare(3, 400)], comes: {} },
    { what: "and back a week later", lines: [...toSpare(3, 400), ...fromSpare(11, 400)], comes: {} },
    { what: "and back in two parts", lines: [...toSpare(3, 400), ...fromSpare(3, 150), ...fromSpare(5, 250)], comes: {} },
  ],
  "sent to the joint account by mistake": [
    { what: "and back the same day", lines: [...toJoint(3, 400), ...fromJoint(3, 400)], comes: {} },
    { what: "and back a week later: asked, and nothing until then", lines: [...toJoint(3, 400), ...fromJoint(11, 400)], comes: {}, asks: 1 },
    { what: "and back in part: asked, and nothing until then", lines: [...toJoint(3, 400), ...fromJoint(3, 250)], comes: {}, asks: 1 },
    { what: "and back in two parts", lines: [...toJoint(3, 400), ...fromJoint(3, 150), ...fromJoint(5, 250)], comes: {}, asks: 2, gap: true },
    { what: "by your partner, and back", lines: [on("Joint", 3, `From ${PARTNER}`, 400), on("Joint", 3, `To ${PARTNER}`, -400)], comes: {} },
  ],
  "sent to a person by mistake": [
    { what: "and given back the same day", lines: [toFriend(3, 400), fromFriend(3, 400)], comes: {} },
    { what: "and given back the next day: asked, and nothing until then", lines: [toFriend(3, 400), fromFriend(4, 400)], comes: {}, asks: 1 },
    { what: "and given back two weeks later: asked, and as it was filed until then", lines: [toFriend(3, 400), fromFriend(17, 400)], comes: { spent: 400, waiting: 400 }, asks: 1 },
    { what: "and given back two weeks later, once you said so", lines: [toFriend(3, 400), fromFriend(17, 400)], comes: {}, answer: "mistake" },
    { what: "and given back in part on another day: looks like their share of a cost, so both lines wait for you", lines: [toFriend(3, 400), fromFriend(4, 250)], comes: { spent: 400, waiting: 250 } },
    { what: "by them, and you give it back the next day", lines: [fromFriend(3, 400), toFriend(4, 400)], comes: {}, asks: 1 },
  ],
  "money lent to a friend": [
    { what: "isn't spent", lines: [toFriend(3, 400)], say: withFriend, comes: { withOthers: 400 }, owes: 400 },
    { what: "comes back whole", lines: [toFriend(3, 400), fromFriend(20, 400)], say: withFriend, comes: {}, owes: 0 },
    { what: "comes back bit by bit", lines: [toFriend(3, 400), fromFriend(10, 150), fromFriend(25, 250)], say: withFriend, comes: {}, owes: 0 },
    { what: "comes back in part: the rest is still with them", lines: [toFriend(3, 400), fromFriend(10, 150)], say: withFriend, comes: { withOthers: 250 }, owes: 250 },
  ],
  "money a friend lent you": [
    { what: "isn't earned", lines: [fromFriend(3, 400)], say: withFriend, comes: { withOthers: -400 }, owes: -400 },
    { what: "isn't spent when you give it back", lines: [fromFriend(3, 400), toFriend(20, 400)], say: withFriend, comes: {}, owes: 0 },
    { what: "isn't spent when you give part of it back", lines: [fromFriend(3, 400), toFriend(20, 150)], say: withFriend, comes: { withOthers: -250 }, owes: -250 },
    { what: "much more than you owe is something else too: yours to say", lines: [fromFriend(3, 40), toFriend(20, 150)], say: withFriend, comes: { spent: 150, withOthers: -40 }, owes: -40 },
  ],
  "a deposit": [
    { what: "comes back whole", lines: [on("Main", 3, "Landlord deposit", -900), on("Main", 28, "Landlord deposit", 900)], comes: {} },
    { what: "comes back in part: what they kept is what it cost", lines: [on("Main", 3, "Landlord deposit", -900), on("Main", 28, "Landlord deposit", 700)], comes: { spent: 200 } },
  ],
  "a refund": [
    { what: "of the whole purchase", lines: [on("Main", 3, "Chair shop", -80), on("Main", 12, "Chair shop", 80)], comes: {} },
    { what: "of a part", lines: [on("Main", 3, "Chair shop", -80), on("Main", 12, "Chair shop", 30)], comes: { spent: 50 } },
    { what: "of one of two equal charges", lines: [on("Main", 3, "Chair shop", -80), { ...on("Main", 3, "Chair shop", -80) }, on("Main", 6, "Chair shop", 80)], comes: { spent: 80 } },
    { what: "on the joint account", lines: [on("Joint", 3, "Chair shop", -80), on("Joint", 12, "Chair shop", 30)], comes: { spent: 25 } },
    { what: "of a cost you split: your friend's half is theirs again", lines: [on("Main", 3, "Side cafe", -80), on("Main", 12, "Side cafe", 80)], say: halves, comes: {}, owes: 0 },
    { what: "of a part of a cost you split", lines: [on("Main", 3, "Side cafe", -80), on("Main", 12, "Side cafe", 30)], say: halves, comes: { spent: 25, withOthers: 25 }, owes: 25 },
    { what: "of a cost you split, after your friend paid: their half is theirs to get", lines: [on("Main", 3, "Side cafe", -80), fromFriend(5, 40), on("Main", 12, "Side cafe", 80)], say: halves, comes: { withOthers: -40 }, owes: -40 },
    { what: "that could be of a cost you split or of another one: as before", lines: [on("Main", 3, "Side cafe", -80), on("Main", 4, "Side cafe", -60), on("Main", 12, "Side cafe", 30)], say: halves, comes: { spent: 70, withOthers: 40 }, owes: 40 },
    { what: "with no payment to that shop anywhere: waits for you", lines: [on("Main", 12, "Chair shop", 80)], comes: { waiting: 80 } },
    { what: "of more than you paid there: waits for you", lines: [on("Main", 3, "Chair shop", -10), on("Main", 12, "Chair shop", 80)], comes: { spent: 10, waiting: 80 } },
    { what: "of two purchases at once", lines: [on("Main", 3, "Chair shop", -50), on("Main", 4, "Chair shop", -40), on("Main", 12, "Chair shop", 80)], comes: { spent: 10 } },
    { what: "onto another account of yours: waits for you", lines: [on("Main", 3, "Chair shop", -80), on("Spare", 12, "Chair shop", 80)], comes: { spent: 80, waiting: 80 } },
    { what: "onto your card, of something the joint account paid: waits for you", lines: [on("Joint", 3, "Chair shop", -80), on("Main", 12, "Chair shop", 80)], comes: { spent: 40, waiting: 80 } },
    { what: "into the joint account, of something you paid: waits for you", lines: [on("Main", 3, "Chair shop", -80), on("Joint", 12, "Chair shop", 80)], comes: { spent: 80, waiting: 80 } },
    { what: "of small change isn't worth a question", lines: [on("Main", 12, "Chair shop", 5)], comes: { spent: -5 } },
  ],
  "a card you top up and can only spend in one place": [
    { what: "is spent when you top it up", lines: [on("Main", 3, "Side cafe card", -50)], comes: { spent: 50 } },
    { what: "what you get back of it takes off what you spent", lines: [on("Main", 3, "Side cafe card", -50), on("Main", 20, "Side cafe card", 30)], comes: { spent: 20 } },
  ],
  "paid in parts": [
    { what: "each part is spent when you pay it", lines: [on("Main", 3, "Chair shop", -40), on("Main", 13, "Chair shop", -40), on("Main", 23, "Chair shop", -40)], comes: { spent: 120 } },
    { what: "and sent back halfway: what you paid comes back", lines: [on("Main", 3, "Chair shop", -40), on("Main", 13, "Chair shop", -40), on("Main", 20, "Chair shop", 80)], comes: {} },
  ],
  "collecting money for someone else": [
    { what: "isn't earned while it waits with you", lines: [fromFriend(3, 100)], say: withFriend, comes: { withOthers: -100 }, owes: -100 },
    { what: "isn't spent when you pass it on, once you said whose it was", lines: [fromFriend(3, 100), on("Main", 5, "To Kim Third", -100)], say: withFriend, then: withFriend, comes: {}, owes: 0 },
  ],
  "cash": [
    { what: "is spent when you take it out", lines: [on("Main", 3, "ATM withdrawal", -60)], comes: { spent: 60 } },
  ],
  "something of yours you sold": [
    { what: "is earned, once you say so", lines: [on("Main", 3, "Someone Else", 60)], say: (h, id) => h.tally.rows.update(id, { kind: "Earn", needsReview: false }), comes: { earned: 60 } },
  ],
  "paying for someone else": [
    { what: "a dinner split in two: the other half is still with them", lines: [on("Main", 3, "Side cafe", -80)], say: halves, comes: { spent: 40, withOthers: 40 }, owes: 40 },
    { what: "they pay their half back days later", lines: [on("Main", 3, "Side cafe", -80), fromFriend(20, 40)], say: halves, comes: { spent: 40 }, owes: 0 },
    { what: "they pay back in part", lines: [on("Main", 3, "Side cafe", -80), fromFriend(20, 15)], say: halves, comes: { spent: 40, withOthers: 25 }, owes: 25 },
    { what: "they round up a little: the rest is for next time", lines: [on("Main", 3, "Side cafe", -80), fromFriend(20, 41)], say: halves, comes: { spent: 40, withOthers: -1 }, owes: -1 },
    { what: "the joint account pays you back a shared purchase", lines: [on("Main", 3, "Chair shop", -80), ...fromJoint(5, 80)], comes: { spent: 40 } },
    { what: "it pays you back two purchases at once", lines: [on("Main", 3, "Chair shop", -80), on("Main", 4, "Side cafe", -20), ...fromJoint(6, 100)], comes: { spent: 50 } },
  ],
};

const NOTHING = { spent: 0, earned: 0, saved: 0, withOthers: 0, waiting: 0 };
const END = "2026-12-31";

async function live({ lines, say, then, answer }: Situation, bitByBit: boolean) {
  const h = await home(bitByBit ? lines[0]!.date : END);
  const all = importable(lines);
  const days = bitByBit ? [...new Set(all.map((l) => l.date))] : [];
  const first = all.slice(0, 1);
  // What you say about a payment comes before the later ones do.
  if (say) {
    await h.sync(first);
    await say(h, (await h.tally.rows.list())[0]!.id);
  }
  for (const d of days) await h.sync(all.filter((l) => l.date === d), d);
  await h.sync(all, END);
  if (then) await then(h, (await h.tally.rows.list()).find((r) => r.date === lines.at(-1)!.date)!.id);
  if (answer) for (const q of (await h.tally.places.list()).returned) await h.tally.places.returned(q.id, answer);
  const asks = (await h.tally.places.list()).returned.length;
  const owes = (await h.tally.debts.balances()).find((b) => b.personId === h.friend)?.owes ?? 0;
  return { ...(await sums(h.tally)), owes, asks };
}

describe.each(Object.entries(LIFE))("%s", (_, situations) => {
  for (const s of situations)
    (s.gap ? it.fails : it)(`${s.gap ? "GAP: " : ""}${s.what}`, async () => {
      const comes = { ...NOTHING, ...s.comes, owes: s.owes ?? 0, asks: s.asks ?? 0 };
      expect([await live(s, false), await live(s, true)]).toEqual([comes, comes]);
    });
});
