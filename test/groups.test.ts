import { describe, expect, it } from "vitest";
import { parseRevolut } from "../src/core/parsers/revolut";
import { classify, classifyAll } from "./helpers/classify";
import { knowFor } from "./helpers/know";

const household = { self: /meikalainen|matti/i, partner: /virtanen|liisa/i };
const profile = knowFor(household);
const HEAD = "Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance\n";

describe("Revolut edge rows", () => {
  it("counts a card payment from a savings pocket as spending", () => {
    const [r] = parseRevolut(HEAD + "Card Payment,Savings,2026-10-01 10:00:00,2026-10-01 10:00:01,Spotify,-10.99,0.00,EUR,COMPLETED,5.00\n").map((x) =>
      classify(x, profile),
    );
    expect(r.kind).toBe("Spend");
  });

  it("turns a plan fee (amount 0, fee only) into a cost", () => {
    const csv = HEAD + "Fee,Current,2026-10-02 10:00:00,2026-10-02 10:00:01,Premium plan fee,0.00,10.99,EUR,COMPLETED,5.00\n";
    const [r] = parseRevolut(csv);
    expect(r.amount).toBe(-10.99);
    expect(r.fee ?? 0).toBe(0);
    // Same id as before the fix, so re-imports don't duplicate the row.
    expect(r.importId).toContain("0.00");
  });
});

describe("a pocket that isn't yours: the kitty of a club", () => {
  const keeper = knowFor({ ...household, kitty: { account: "Revolut", pocket: "Kitty" } });
  const csv =
    HEAD +
    "Card Payment,Kitty,2026-11-20 09:00:00,2026-11-20 15:00:00,Sports Hall,-20.00,0.00,EUR,COMPLETED,10.00\n" +
    "Transfer,Kitty,2026-09-04 10:00:00,2026-09-04 10:00:00,Top-up from Main,130.00,0.00,EUR,COMPLETED,140.00\n" +
    "Transfer,Current,2026-09-03 10:00:00,2026-09-03 10:00:01,From EUR Savings Vault,20.00,0.00,EUR,COMPLETED,20.00\n";
  const [card, topUp, mine] = parseRevolut(csv).map((x) => classify(x, keeper));

  it("leaves the club's card spending out of yours", () => {
    expect(card).toMatchObject({ kind: "Spend", category: "Club", share: 0, amountHome: -20.00 });
  });

  it("counts money moved into the pocket as money spent on the club", () => {
    expect(topUp).toMatchObject({ kind: "Spend", category: "Club", share: 1, amount: -130, amountHome: -130 });
    expect(topUp.importId).toContain("130.00");
  });

  it("doesn't import the club's card spending at all, only what you put in", () => {
    const rows = classifyAll(parseRevolut(csv), keeper);
    expect(rows.map((r) => r.name)).toEqual(["Top-up from Main", "From EUR Savings Vault"]);
    expect(classifyAll(parseRevolut(csv), profile)).toHaveLength(3);
  });

  it("leaves your own pockets alone", () => {
    expect(mine).toMatchObject({ kind: "Move", to: "Rainy Day" });
    const [r] = parseRevolut(csv).map((x) => classify(x, profile));
    expect(r.kind).toBe("Spend");
    expect(r.share).toBe(1); // the card line, without the kitty rule
  });
});
