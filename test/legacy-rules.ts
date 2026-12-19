import { isJoint, shareOf, type AccountDef } from "../src/core/accounts";
import { DEMO_ACCOUNTS as DEMO } from "../src/core/demo";
import type { Kind, LedgerRow, RawRow } from "../src/core/types";

/**
 * Who is who. Kept out of the code: the worker builds it from env vars,
 * tests use made-up names.
 */
export interface Profile {
  /** Matches your own name as banks print it, e.g. /meikalainen|matti/i */
  self: RegExp;
  /** Matches your partner's name. */
  partner: RegExp;
  /** Matches the employer's name on salary payments. */
  employer?: RegExp;
  /**
   * Revolut pocket (its "Product" name in the CSV) that belongs to a family member's
   * linked account. Card spending from it is theirs, not yours; money moved into it
   * counts as money you send to family.
   */
  familyPocket?: string;
}

export function profileFromEnv(env: {
  SELF_NAME_PATTERN?: string;
  PARTNER_NAME_PATTERN?: string;
  EMPLOYER_PATTERN?: string;
  FAMILY_POCKET?: string;
}): Profile {
  return {
    self: new RegExp(env.SELF_NAME_PATTERN || "^$", "i"),
    partner: new RegExp(env.PARTNER_NAME_PATTERN || "^$", "i"),
    employer: env.EMPLOYER_PATTERN ? new RegExp(env.EMPLOYER_PATTERN, "i") : undefined,
    familyPocket: env.FAMILY_POCKET || undefined,
  };
}

/** Merchant name -> category (names match the existing Notion Category options). */
const CATEGORY_RULES: [RegExp, string][] = [
  [/kodit|vuokra/i, "Housing & Rent"],
  [/\bfees?\b$|service fee|plan fee/i, "Fees"],
  [/\bhelen\b|\bdna\b|moi mobiili|elisa|telia/i, "Phone & Utilities"],
  [/booking\.com|hotel|airbnb|hostel/i, "Accommodation"],
  [/prisma|k-ruoka|k-market|lidl|alepa|s-market|resq club|herkku/i, "Groceries & Food"],
  [/cafe|kahvila|ravintola|restaurant|ristorante|kfc|mcdonald|fazer|espresso house|canteen|thai|wolt|foodora|uber eats|starbucks|burger king|pizza/i, "Dining & Cafes"],
  [/google|claude|anthropic|cloudflare|openai|playstation|bookbeat|spotify|netflix|apple\.com|icloud/i, "Subscriptions & Tech"],
  [/helsingin seudun liikenne|\bhsl\b|\bvr\b|finnair|uber|bolt|metro|airline|ryanair|norwegian/i, "Transport & Travel"],
  [/apteekki|fitness24seven|epassi|terveys|clinic/i, "Health"],
  [/ikea|clas ohlson|verkkokauppa|tokmanni|finnkino|amazon|temu|aliexpress/i, "Shopping & Miscellaneous"],
];

export function categorize(name: string): string | null {
  for (const [re, cat] of CATEGORY_RULES) if (re.test(name)) return cat;
  return null;
}

const SAVINGS = /flexible cash funds|investment account|robo portfolio|nordnet|savings vault/i;
// Money moving from one of your accounts into another: card top-ups, open banking,
// Trustly (S-Pankki -> Revolut or Nordnet), "Revolut**1234*" on the S-Pankki side.
const TOP_UP = /apple pay deposit|google pay deposit|open banking deposit|top-?up|trustly|revolut\*\*/i;
const CARD_TYPES = new Set(["Card Payment", "Charge", "CARD"]);
// A currency conversion inside one bank (Wise "Converted 500.00 EUR to 3,641.72 CNY", also with the
// "BALANCE-123 " prefix and "(fee: …)" the bank API adds). Money stays yours, so it never counts:
// money sent to family counts once, on the payout row ("Sent money to <you>").
const CONVERSION = /\bconverted [\d,.]+ [a-z]{3} to [\d,.]+ [a-z]{3}\b/i;

type OldKind = "Expense" | "Income" | "Transfer" | "Saving" | "Exchange" | "Reimbursement" | "Repayment";
type Decision = { kind: OldKind; category?: string | null; review?: boolean; note?: string; share?: number; amount?: number };

/** Same category as money sent to family (report.ts SENT_HOME_CATEGORY). */
export const FAMILY_CATEGORY = "Family abroad";

/** Rows of the family member's pocket (see Profile.familyPocket), or null for any other row. */
function decideFamilyPocket(r: RawRow, p: Profile): Decision | null {
  if (!p.familyPocket || r.account !== "Revolut" || r.notes !== `Revolut ${p.familyPocket}`) return null;
  if (r.amount > 0)
    // Money you put into their pocket: the bank shows it as coming in, for you it's money out.
    return { kind: "Expense", category: FAMILY_CATEGORY, amount: -r.amount, note: "Moved into your family member's pocket" };
  return { kind: "Expense", category: FAMILY_CATEGORY, share: 0, note: "Paid from your family member's pocket, not counted as yours" };
}

/**
 * Spending from the family member's pocket is theirs, not yours: tally doesn't keep it.
 * Only the money you put into the pocket counts (as money sent to family).
 */
export const isFamilyPocketSpend = (r: RawRow, p: Profile) => !!p.familyPocket && r.account === "Revolut" && r.notes === `Revolut ${p.familyPocket}` && r.amount < 0;

/** Classifies a batch of bank rows, leaving out the ones tally doesn't keep. */
export const classifyAll = (rows: RawRow[], p: Profile) => rows.filter((r) => !isFamilyPocketSpend(r, p)).map((r) => classify(r, p));

function decidePersonal(r: RawRow, p: Profile): Decision {
  const d = r.name;
  const isIn = r.amount > 0;
  const mentionsSelf = p.self.test(d);
  const mentionsPartner = p.partner.test(d);

  if (mentionsSelf && mentionsPartner) return { kind: "Transfer", category: "Internal Transfer", note: "To/from joint account" };
  if (p.employer?.test(d) && isIn) return { kind: "Income", category: "Salary" };
  const family = decideFamilyPocket(r, p);
  if (family) return family;
  // Card payments made from a Revolut savings pocket are still spending.
  if (SAVINGS.test(d) || (r.notes?.includes("Savings") && !CARD_TYPES.has(r.bankType))) return { kind: "Saving" };
  if (r.bankType === "Exchange" || r.bankType === "CONVERSION" || CONVERSION.test(d)) return { kind: "Exchange" };
  if (r.bankType === "FEE") return { kind: "Expense", category: "Fees" };
  // Wise -> family abroad: you decided this counts as spending.
  if (r.account === "Wise" && r.currency !== "EUR" && !isIn && mentionsSelf)
    return { kind: "Expense", category: "Family abroad", review: r.amountHome === null };
  if (mentionsSelf) return { kind: "Transfer", category: "Internal Transfer", note: "Own account" };
  if (TOP_UP.test(d)) return { kind: "Transfer", category: "Internal Transfer" };
  if (/cashback/i.test(d)) return { kind: "Income", category: "Other Income" };
  if (mentionsPartner)
    return isIn
      ? { kind: "Repayment", review: true, note: "From your partner: paying you back?" }
      : { kind: "Expense", review: true, note: "Paid to partner: shared cost or gift?" };
  if (CARD_TYPES.has(r.bankType)) {
    if (isIn) return { kind: "Reimbursement", category: "Refund / PayPal" };
    const category = categorize(d);
    return { kind: "Expense", category, review: !category };
  }
  if (isIn) return { kind: "Reimbursement", review: true, note: "Money from someone else: repayment or group trip?" };
  // Bank lines without a card/transfer type (S-Pankki) are trusted when a merchant rule matches;
  // payments to other people always get a look.
  const category = categorize(d);
  return { kind: "Expense", category, review: !category || r.bankType === "Transfer" };
}

function decideJoint(r: RawRow, p: Profile): Decision {
  // Everything coming into the joint account is a contribution from one of you.
  if (r.amount > 0) return { kind: "Transfer", category: "Internal Transfer", note: "Contribution to joint account" };
  // Joint -> you or partner: repaying someone who paid a shared bill personally.
  if (p.self.test(r.name) || p.partner.test(r.name))
    return { kind: "Expense", review: true, note: "Joint settlement: shared purchase paid with a personal card" };
  const category = categorize(r.name);
  return { kind: "Expense", category, review: !category };
}

export function classify(r: RawRow, p: Profile, accounts?: AccountDef[]): LedgerRow {
  const joint = isJoint(r.account, accounts ?? DEMO);
  const dec = joint ? decideJoint(r, p) : decidePersonal(r, p);
  const amount = dec.amount ?? r.amount;
  // The seven old kinds, as the three new ones (what migration 0011 does to stored rows).
  const kind: Kind = dec.kind === "Income" ? "Earn" : dec.kind === "Expense" || dec.kind === "Reimbursement" ? "Spend" : "Move";
  const text = `${r.name} ${r.notes ?? ""}`;
  const to =
    dec.kind === "Exchange" ? r.account
    : dec.kind === "Repayment" ? "person"
    : dec.kind !== "Saving" ? null
    : /flexible cash funds/i.test(text) ? "Revolut Savings"
    : /investment account|robo portfolio|revolut invest|brokerage/i.test(text) ? "Revolut Invest"
    : /nordnet|trustly/i.test(text) ? "Nordnet"
    : /danske/i.test(text) ? "Danske Savings"
    : "Savings";
  return {
    ...r,
    amount,
    amountHome: dec.amount !== undefined && r.amountHome != null ? (r.amountHome * dec.amount) / r.amount : (r.amountHome ?? null),
    kind,
    category: dec.category ?? null,
    ...(to ? { to } : {}),
    share: dec.share ?? shareOf(r.account, accounts ?? DEMO),
    needsReview: dec.review ?? false,
    notes: [r.notes, dec.note].filter(Boolean).join(" · ") || undefined,
  };
}

/** Totals that should match what you'd expect from a statement: your share only, transfers ignored. */
export function summarize(rows: LedgerRow[]) {
  const sum = (is: (r: LedgerRow) => boolean) =>
    Math.round(rows.filter(is).reduce((s, r) => s + (r.amountHome ?? 0) * r.share, 0) * 100) / 100;
  const byCategory: Record<string, number> = {};
  for (const r of rows)
    if (r.kind === "Spend" && (r.amountHome ?? 0) <= 0) {
      const c = r.category ?? "Uncategorised";
      byCategory[c] = Math.round(((byCategory[c] ?? 0) + (r.amountHome ?? 0) * r.share) * 100) / 100;
    }
  return {
    rows: rows.length,
    expenses: sum((r) => r.kind === "Spend" && (r.amountHome ?? 0) <= 0),
    income: sum((r) => r.kind === "Earn"),
    reimbursements: sum((r) => r.kind === "Spend" && (r.amountHome ?? 0) > 0),
    saved: sum((r) => r.kind === "Move" && !!r.to && r.to !== "person" && r.to !== r.account),
    needsReview: rows.filter((r) => r.needsReview).length,
    byCategory,
  };
}
