/**
 * A test household's rules: a Finnish household with a Revolut / S-Pankki / Wise setup, a joint account
 * and a family member's pocket. These used to be code (src/rules/fi.ts); now they are a user's data, so
 * tests build them as things (`fiThings`) the way migration 0013 wrote the first owner's.
 * First matching rule wins, so the order is the logic.
 */
import type { Rule } from "../../src/core/rule-engine";
import type { Thing } from "../../src/core/project";

export const FAMILY_CATEGORY = "Family abroad";
const CARD = ["Card Payment", "Charge", "CARD"];

/** Merchant name -> category (names match the existing Category options). */
const cat = (re: RegExp, category: string): [string, string] => [re.source, category];
export const FI_CATEGORIES: [string, string][] = [
  cat(/kodit|vuokra/i, "Housing & Rent"),
  cat(/\bfees?\b$|service fee|plan fee/i, "Fees"),
  cat(/\bhelen\b|\bdna\b|moi mobiili|elisa|telia/i, "Phone & Utilities"),
  cat(/booking\.com|hotel|airbnb|hostel/i, "Accommodation"),
  cat(/prisma|k-ruoka|k-market|lidl|alepa|s-market|resq club|herkku/i, "Groceries & Food"),
  cat(/cafe|kahvila|ravintola|restaurant|ristorante|kfc|mcdonald|fazer|espresso house|canteen|thai|wolt|foodora|uber eats|starbucks|burger king|pizza/i, "Dining & Cafes"),
  cat(/google|claude|anthropic|cloudflare|openai|playstation|bookbeat|spotify|netflix|apple\.com|icloud/i, "Subscriptions & Tech"),
  cat(/helsingin seudun liikenne|\bhsl\b|\bvr\b|finnair|uber|bolt|metro|airline|ryanair|norwegian/i, "Transport & Travel"),
  cat(/apteekki|fitness24seven|epassi|terveys|clinic/i, "Health"),
  cat(/ikea|clas ohlson|verkkokauppa|tokmanni|finnkino|amazon|temu|aliexpress/i, "Shopping & Miscellaneous"),
];

// Savings and investment products, as they show up in the descriptions.
const SAVINGS = /flexible cash funds|investment account|robo portfolio|nordnet|savings vault/i.source;
// Money moving from one of your accounts into another: card top-ups, open banking,
// Trustly (S-Pankki -> Revolut or Nordnet), "Revolut**1234*" on the S-Pankki side.
const TOP_UP = /apple pay deposit|google pay deposit|open banking deposit|top-?up|trustly|revolut\*\*/i.source;
// A currency conversion inside one bank (Wise "Converted 500.00 EUR to 3,641.72 CNY", also with the
// "BALANCE-123 " prefix and "(fee: …)" the bank API adds). Money stays yours, so it never counts:
// money sent to family counts once, on the payout row ("Sent money to <you>").
const CONVERSION = /\bconverted [\d,.]+ [a-z]{3} to [\d,.]+ [a-z]{3}\b/i.source;

export const fiRules = (o: { employer?: string; pocket?: string } = {}): Rule[] => [
  // ---- the joint account: what the two of you do with it ----
  { id: "joint-contribution", when: { joint: true, direction: "in" }, then: { kind: "Move", category: "Internal Transfer", note: "Contribution to joint account" }, why: "Everything coming into the joint account is a contribution from one of you." },
  { id: "joint-settlement", when: { joint: true, mentionsAny: ["me", "partner"] }, then: { kind: "Spend", review: true, note: "Joint settlement: shared purchase paid with a personal card" }, why: "Joint to you or your partner: repaying someone who paid a shared bill personally." },
  { id: "joint-spend", when: { joint: true }, then: { kind: "Spend", category: "@merchant", review: "noCategory" } },

  // ---- your own accounts ----
  { id: "to-from-joint", when: { joint: false, mentionsAll: ["me", "partner"] }, then: { kind: "Move", category: "Internal Transfer", note: "To/from joint account" }, why: "Both of your names on the line: money between you and the joint account." },
  ...(o.employer ? [{ id: "salary", when: { joint: false, name: o.employer, direction: "in" }, then: { kind: "Earn", category: "Salary" } } as Rule] : []),
  ...(o.pocket
    ? ([
        { id: "family-pocket-in", when: { joint: false, account: "Revolut", notesIs: `Revolut ${o.pocket}`, direction: "in" }, then: { kind: "Spend", category: FAMILY_CATEGORY, amount: "negate", note: "Moved into your family member's pocket" }, why: "Money you put into their pocket: the bank shows it as coming in, for you it's money out." },
        { id: "family-pocket-out", when: { joint: false, account: "Revolut", notesIs: `Revolut ${o.pocket}` }, then: { kind: "Spend", category: FAMILY_CATEGORY, share: 0, note: "Paid from your family member's pocket, not counted as yours", skip: true }, why: "Their card spending is theirs: tally doesn't keep it." },
      ] as Rule[])
    : []),
  { id: "saving-name", when: { joint: false, name: SAVINGS }, then: { kind: "Move", to: "@savings" } },
  // Card payments made from a Revolut savings pocket are still spending.
  { id: "saving-pocket", when: { joint: false, notesIncludes: "Savings", bankTypeNot: CARD }, then: { kind: "Move", to: "@savings" } },
  { id: "exchange-type", when: { joint: false, bankType: ["Exchange", "CONVERSION"] }, then: { kind: "Move", to: "@account" } },
  { id: "exchange-text", when: { joint: false, name: CONVERSION }, then: { kind: "Move", to: "@account" } },
  { id: "bank-fee", when: { joint: false, bankType: ["FEE"] }, then: { kind: "Spend", category: "Fees" } },
  // Wise -> family abroad: you decided this counts as spending.
  { id: "wise-to-family", when: { joint: false, account: "Wise", currencyNot: "EUR", direction: "out", mentionsAny: ["me"] }, then: { kind: "Spend", category: FAMILY_CATEGORY, review: "noHomeAmount" } },
  { id: "own-account", when: { joint: false, mentionsAny: ["me"] }, then: { kind: "Move", category: "Internal Transfer", note: "Own account" } },
  { id: "top-up", when: { joint: false, name: TOP_UP }, then: { kind: "Move", category: "Internal Transfer" } },
  { id: "cashback", when: { joint: false, name: "cashback" }, then: { kind: "Earn", category: "Other Income" } },
  { id: "partner-in", when: { joint: false, mentionsAny: ["partner"], direction: "in" }, then: { kind: "Move", to: "person", review: true, note: "From your partner: paying you back?" } },
  { id: "partner-out", when: { joint: false, mentionsAny: ["partner"] }, then: { kind: "Spend", review: true, note: "Paid to partner: shared cost or gift?" } },
  { id: "card-refund", when: { joint: false, bankType: CARD, direction: "in" }, then: { kind: "Spend", category: "Refund / PayPal" } },
  { id: "card-spend", when: { joint: false, bankType: CARD }, then: { kind: "Spend", category: "@merchant", review: "noCategory" } },
  { id: "money-in", when: { joint: false, direction: "in" }, then: { kind: "Spend", review: true, note: "Money from someone else: repayment or group trip?" } },
  // Bank lines without a card/transfer type (S-Pankki) are trusted when a merchant rule matches;
  // payments to other people always get a look.
  { id: "money-out", when: { joint: false }, then: { kind: "Spend", category: "@merchant", review: "noCategoryOrTransfer" } },
];

/** Which savings or investment account a saving row moves money to. */
export const FI_SAVINGS: [string, string][] = [
  ["flexible cash funds", "Revolut Savings"],
  ["investment account|robo portfolio|revolut invest|brokerage", "Revolut Invest"],
  ["nordnet|trustly", "Nordnet"],
  ["danske", "Danske Savings"],
];

/** Own money with no other side found: Trustly is Nordnet, a transfer to yourself from these accounts is Danske. */
export const FI_UNPAIRED: Rule[] = [
  { id: "unpaired-trustly", when: { name: "trustly" }, then: { kind: "Move", to: "Nordnet" }, why: "Trustly from S-Pankki without a Revolut top-up goes to Nordnet." },
  { id: "unpaired-self-revolut", when: { account: "Revolut", mentionsAny: ["me"] }, then: { kind: "Move", to: "Danske Savings" }, why: "To yourself with no other side: your Danske savings." },
  { id: "unpaired-self-spankki", when: { account: "S-Pankki", mentionsAny: ["me"] }, then: { kind: "Move", to: "Danske Savings" }, why: "To yourself with no other side: your Danske savings." },
];

let n = 0;
const thing = (key: string, data: Record<string, unknown>): Thing => ({ id: `rule-${++n}`, type: "rule", key, name: key, data, archived: false });

/** The household's rules as rule things (see src/core/know.ts). */
export function fiThings(o: { employer?: string; pocket?: string } = {}): Thing[] {
  return [
    ...fiRules(o).map((r, i) => thing(r.id, { list: "row", order: i, when: r.when, then: r.then, ...(r.why ? { why: r.why } : {}) })),
    ...FI_UNPAIRED.map((r, i) => thing(r.id, { list: "unpaired", order: i, when: r.when, then: r.then, why: r.why })),
    ...FI_CATEGORIES.map(([pattern, category], i) => thing(`category-${i}`, { list: "category", order: i, pattern, category })),
    ...FI_SAVINGS.map(([pattern, account], i) => thing(`savings-${i}`, { list: "savings", order: i, pattern, account })),
  ];
}

/** Which categories this household's Inbox answers and matching file into (category thing data `answer`). */
export const FI_ANSWERS = { gift: "Gifts", "gift-in": "Other Income", refund: "Refund / PayPal", payback: "Reimbursement / Roommate", move: "Internal Transfer", "other-spend": "Other Expense" } as const;
