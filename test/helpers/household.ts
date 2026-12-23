/**
 * The test household's rules (all made up): an everyday account, a small business, an account shared with a
 * partner, travel money in several currencies, a summer house paid for in kroner, and the kitty of a sports
 * club that one of them keeps in a pocket of their own account. They are a user's data, never code, so tests
 * tell them to tally as things. First matching rule wins, so the order is the logic.
 */
import type { Rule } from "../../src/core/rule-engine";
import type { Thing } from "../../src/core/project";

export const CLUB = "Club";
export const SUMMER_HOUSE = "Summer House";
const CARD = ["Card Payment", "Charge", "CARD"];

/** The pocket that holds the club's money: the account it is in, and the pocket's name. */
export interface Kitty {
  account: string;
  pocket: string;
}

/** Merchant name -> category. */
export const HOUSE_CATEGORIES: [string, string][] = [
  ["housing|\\brent\\b", "Housing"],
  ["\\bfees?\\b$|service fee|plan fee", "Fees"],
  ["power company|phone co", "Utilities"],
  ["hotel|hostel", "Lodging"],
  ["greengrocer|corner foods|lidl", "Groceries"],
  ["cafe|restaurant|pizza", "Restaurants"],
  ["spotify|netflix", "Subscriptions"],
  ["city transit|airline|\\bbus\\b", "Travel"],
  ["pharmacy|clinic", "Health"],
  ["ikea|book corner", "Shopping"],
];

// Savings and investment products, as they show up in the descriptions.
const SAVINGS = "savings vault|investment account|index fund|fixed term";
// Money moving from one of your accounts into another: card top-ups, open banking, a broker's deposit.
const TOP_UP = "apple pay deposit|google pay deposit|open banking deposit|top-?up|broker deposit";
// A currency conversion inside one bank (Wise "Converted 400.00 EUR to 3,000.00 DKK", also with the "BALANCE-123 "
// prefix and "(fee: …)" the bank API adds). Money stays yours, so it never counts: it does once, on the payout row.
const CONVERSION = "\\bconverted [\\d,.]+ [a-z]{3} to [\\d,.]+ [a-z]{3}\\b";

export const houseRules = (o: { employer?: string; kitty?: Kitty } = {}): Rule[] => [
  // ---- the joint account: what the two of you do with it ----
  { id: "joint-contribution", when: { joint: true, direction: "in" }, then: { kind: "Move", category: "Transfers", note: "Contribution to joint account" }, why: "Everything coming into the joint account is a contribution from one of you." },
  { id: "joint-settlement", when: { joint: true, mentionsAny: ["me", "partner"] }, then: { kind: "Spend", review: true, note: "Joint settlement: shared purchase paid with a personal card" }, why: "Joint to you or your partner: repaying someone who paid a shared bill personally." },
  { id: "joint-spend", when: { joint: true }, then: { kind: "Spend", category: "@merchant", review: "noCategory" } },

  // ---- your own accounts ----
  { id: "to-from-joint", when: { joint: false, mentionsAll: ["me", "partner"] }, then: { kind: "Move", category: "Transfers", note: "To/from joint account" }, why: "Both of your names on the line: money between you and the joint account." },
  ...(o.employer ? [{ id: "salary", when: { joint: false, name: o.employer, direction: "in" }, then: { kind: "Earn", category: "Salary" } } as Rule] : []),
  ...(o.kitty
    ? ([
        { id: "kitty-in", when: { joint: false, account: o.kitty.account, notesIs: `${o.kitty.account} ${o.kitty.pocket}`, direction: "in" }, then: { kind: "Spend", category: CLUB, amount: "negate", note: "Paid into the club's kitty" }, why: "What you pay into the kitty: the bank shows it as coming in, for you it's money out." },
        { id: "kitty-out", when: { joint: false, account: o.kitty.account, notesIs: `${o.kitty.account} ${o.kitty.pocket}` }, then: { kind: "Spend", category: CLUB, share: 0, note: "Paid from the club's kitty, not counted as yours", skip: true }, why: "What the club buys is the club's: tally doesn't keep it." },
      ] as Rule[])
    : []),
  { id: "saving-name", when: { joint: false, name: SAVINGS }, then: { kind: "Move", to: "@savings" } },
  // Card payments made from a savings pocket are still spending.
  { id: "saving-pocket", when: { joint: false, notesIncludes: "Savings", bankTypeNot: CARD }, then: { kind: "Move", to: "@savings" } },
  { id: "exchange-type", when: { joint: false, bankType: ["Exchange", "CONVERSION"] }, then: { kind: "Move", to: "@account" } },
  { id: "exchange-text", when: { joint: false, name: CONVERSION }, then: { kind: "Move", to: "@account" } },
  { id: "bank-fee", when: { joint: false, bankType: ["FEE"] }, then: { kind: "Spend", category: "Fees" } },
  { id: "summer-house", when: { joint: false, currencyNot: "EUR", direction: "out", mentionsAny: ["me"] }, then: { kind: "Spend", category: SUMMER_HOUSE, review: "noHomeAmount" }, why: "Foreign money you send to yourself pays for the summer house." },
  { id: "own-account", when: { joint: false, mentionsAny: ["me"] }, then: { kind: "Move", category: "Transfers", note: "Own account" } },
  { id: "top-up", when: { joint: false, name: TOP_UP }, then: { kind: "Move", category: "Transfers" } },
  { id: "cashback", when: { joint: false, name: "cashback" }, then: { kind: "Earn", category: "Other Income" } },
  { id: "partner-in", when: { joint: false, mentionsAny: ["partner"], direction: "in" }, then: { kind: "Move", to: "person", review: true, note: "From your partner: paying you back?" } },
  { id: "partner-out", when: { joint: false, mentionsAny: ["partner"] }, then: { kind: "Spend", review: true, note: "Paid to partner: shared cost or gift?" } },
  { id: "card-refund", when: { joint: false, bankType: CARD, direction: "in" }, then: { kind: "Spend", category: "Refunds" } },
  { id: "card-spend", when: { joint: false, bankType: CARD }, then: { kind: "Spend", category: "@merchant", review: "noCategory" } },
  { id: "money-in", when: { joint: false, direction: "in" }, then: { kind: "Spend", review: true, note: "Money from someone else: repayment or group trip?" } },
  // Bank lines without a card or transfer type are trusted when a merchant rule matches; payments to other people always get a look.
  { id: "money-out", when: { joint: false }, then: { kind: "Spend", category: "@merchant", review: "noCategoryOrTransfer" } },
];

/** Which savings or investment account a saving row moves money to. */
export const HOUSE_SAVINGS: [string, string][] = [
  ["savings vault", "Rainy Day"],
  ["investment account|index fund", "Index Funds"],
  ["fixed term", "Fixed Term"],
];

/** Own money with no other side found: a broker's deposit is invested, a transfer to yourself is put on the fixed term. */
export const HOUSE_UNPAIRED: Rule[] = [
  { id: "unpaired-broker", when: { name: "broker" }, then: { kind: "Move", to: "Index Funds" }, why: "A broker's deposit with no other side goes into funds." },
  { id: "unpaired-self", when: { account: "Everyday", mentionsAny: ["me"] }, then: { kind: "Move", to: "Fixed Term" }, why: "To yourself with no other side: your fixed-term savings." },
];

let n = 0;
const thing = (key: string, data: Record<string, unknown>): Thing => ({ id: `rule-${++n}`, type: "rule", key, name: key, data, archived: false });

/** The household's rules as rule things (see src/core/know.ts). */
export function houseThings(o: { employer?: string; kitty?: Kitty } = {}): Thing[] {
  return [
    ...houseRules(o).map((r, i) => thing(r.id, { list: "row", order: i, when: r.when, then: r.then, ...(r.why ? { why: r.why } : {}) })),
    ...HOUSE_UNPAIRED.map((r, i) => thing(r.id, { list: "unpaired", order: i, when: r.when, then: r.then, why: r.why })),
    ...HOUSE_CATEGORIES.map(([pattern, category], i) => thing(`category-${i}`, { list: "category", order: i, pattern, category })),
    ...HOUSE_SAVINGS.map(([pattern, account], i) => thing(`savings-${i}`, { list: "savings", order: i, pattern, account })),
  ];
}

/** Which categories this household's Inbox answers and matching file into (category thing data `answer`). */
export const HOUSE_ANSWERS = { gift: "Gifts", "gift-in": "Other Income", refund: "Refunds", payback: "Paid Back", move: "Transfers", "other-spend": "Other" } as const;
