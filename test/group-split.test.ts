import { describe, expect, it } from "vitest";
import { costParts, groupBalances, ownerRows, settlePlan, type GroupCost } from "../src/core/group-split";

const all = { a: 1, l: 1, q: 1, r: 1 };
const trip: GroupCost[] = [
  { id: "hotel", cents: 48000, paidBy: "a", split: { by: "weights", weights: all } },
  { id: "car", cents: 32000, paidBy: "l", split: { by: "weights", weights: all } },
  { id: "dinner", cents: 8420, paidBy: "q", split: { by: "weights", weights: all } },
  { id: "groceries", cents: 4387, paidBy: "r", split: { by: "weights", weights: { a: 1, l: 1, r: 1 } } },
];

describe("a cost's parts", () => {
  it("shares by weight in cents and gives a rounding cent to whoever paid", () => {
    expect(costParts(trip[3])).toEqual({ r: 1463, a: 1462, l: 1462 });
    expect(costParts({ id: "x", cents: 1000, paidBy: "a", split: { by: "weights", weights: { a: 1, b: 3 } } })).toEqual({ a: 250, b: 750 });
  });
  it("takes fixed amounts only when they add up", () => {
    expect(costParts({ id: "x", cents: 500, paidBy: "a", split: { by: "amounts", amounts: { a: 0, b: 500 } } })).toEqual({ b: 500 });
    expect(() => costParts({ id: "x", cents: 500, paidBy: "a", split: { by: "amounts", amounts: { b: 400 } } })).toThrow(/add up/);
  });
  it("shares each receipt item among the people ticked on it, discounts too", () => {
    const parts = costParts({
      id: "hiperdino", cents: 635, paidBy: "a",
      split: { by: "items", items: [
        { name: "Nectarines", cents: 250, members: ["a", "l", "q", "r"] },
        { name: "Pistachio yogurt", cents: 385, members: ["a"] },
      ] },
    });
    expect(parts).toEqual({ a: 448, l: 63, q: 62, r: 62 }); // 2.50 / 4: the two spare cents go to the payer, then the next
    const withDiscount = costParts({
      id: "lidl", cents: 300, paidBy: "l",
      split: { by: "items", items: [{ name: "Wine", cents: 400, members: ["a", "l"] }, { name: "Discount", cents: -100, members: ["a", "l"] }] },
    });
    expect(withDiscount).toEqual({ a: 150, l: 150 });
    expect(() => costParts({ id: "x", cents: 100, paidBy: "a", split: { by: "items", items: [{ name: "Gum", cents: 100, members: [] }] } })).toThrow(/Nobody/);
  });
  it("gives spare cents by member order when the payer isn't in the split", () => {
    expect(costParts({ id: "x", cents: 100, paidBy: "z", split: { by: "weights", weights: { a: 1, b: 1, c: 1 } } })).toEqual({ a: 34, b: 33, c: 33 });
  });
  it("splits a lone discount line too (negative parts add up)", () => {
    const p = costParts({ id: "x", cents: 900, paidBy: "a", split: { by: "items", items: [
      { name: "Beer", cents: 1000, members: ["a", "b", "c"] },
      { name: "Discount", cents: -100, members: ["a", "b", "c"] },
    ] } });
    expect(p).toEqual({ a: 300, b: 300, c: 300 });
    expect(Object.values(p).reduce((s, v) => s + v, 0)).toBe(900);
  });
  it("always adds up to the cost", () => {
    for (let cents = 1; cents < 2000; cents += 37) {
      const p = costParts({ id: "x", cents, paidBy: "c", split: { by: "weights", weights: { a: 1, b: 2, c: 3 } } });
      expect(Object.values(p).reduce((s, v) => s + v, 0)).toBe(cents);
    }
  });
});

describe("balances and settling up", () => {
  it("nets what each paid against their parts and finds the fewest transfers", () => {
    const b = groupBalances(["a", "l", "q", "r"], trip);
    expect(b.map((x) => [x.member, x.net])).toEqual([["a", 24433], ["l", 8433], ["q", -13685], ["r", -19181]]);
    expect(b.reduce((s, x) => s + x.net, 0)).toBe(0);
    expect(settlePlan(b)).toEqual([
      { from: "r", to: "a", cents: 19181 },
      { from: "q", to: "a", cents: 5252 },
      { from: "q", to: "l", cents: 8433 },
    ]);
  });
  it("counts payments already made and lists a newcomer with nothing", () => {
    const b = groupBalances(["a", "l", "q", "r", "m"], trip, [{ from: "r", to: "a", cents: 19181 }]);
    expect(b.find((x) => x.member === "r")!.net).toBe(0);
    expect(b.find((x) => x.member === "m")).toEqual({ member: "m", paid: 0, share: 0, net: 0 });
    expect(settlePlan(b)).toHaveLength(2);
  });
});

describe("where the owner's part lands", () => {
  it("goes on the owner's own paying rows when they paid at least their part", () => {
    expect(ownerRows(23567, [{ id: "booking", cents: 48000 }])).toEqual({ rows: [{ id: "booking", mineCents: 23567 }], onSettleOut: 0 });
    const two = ownerRows(10000, [{ id: "x", cents: 30000 }, { id: "y", cents: 10000 }]);
    expect(two.rows).toEqual([{ id: "x", mineCents: 7500 }, { id: "y", mineCents: 2500 }]);
  });
  it("leaves what they paid too little for on their settle-up transfer out", () => {
    expect(ownerRows(23567, [{ id: "taxi", cents: 2000 }])).toEqual({ rows: [{ id: "taxi", mineCents: 2000 }], onSettleOut: 21567 });
    expect(ownerRows(5000, [])).toEqual({ rows: [], onSettleOut: 5000 });
  });
});
