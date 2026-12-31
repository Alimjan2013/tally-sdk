/**
 * Rules as data. A rule says "when a row looks like this, decide that": plain JSON, so a pack of
 * rules can be stored, edited and shared. The first rule that matches a row decides it, and its id
 * is returned so the decision can say why it was made. The rules are your data (things of type
 * "rule"), never code: see `Know`.
 */
import type { CategoryTags } from "./report";
import type { AccountDef } from "./accounts";
import type { Kind, RawRow } from "./types";

/** Tells whether a bank text names someone. */
export interface Matcher {
  test(text: string): boolean;
}

/**
 * What you told tally, read from your data (things): who is who, your rules, which words mean which
 * category or savings account, your accounts. The code holds none of it; a new user starts with nothing.
 */
export interface Know {
  /** Bank texts that name you, and your partner (from the people you added, by relation). */
  me: Matcher;
  partner: Matcher;
  /** Row rules, first match wins. */
  rules: Rule[];
  /** Merchant text -> category, first match wins (regex sources, case-insensitive). */
  categories: [pattern: string, category: string][];
  /** Text on a row -> the savings or investment account it moves money to. */
  savings: [pattern: string, account: string][];
  /** Where an own-account transfer with no other side found went (first match wins). */
  unpaired: Rule[];
  accounts: AccountDef[];
  /** Your home currency (core/currency.ts): what every amount is counted in. */
  currency: string;
  /** Where you live (core/time-zone.ts); null or left out: you haven't said, so days start at midnight UTC. */
  timeZone?: string | null;
  /** Categories you keep apart in reports or that are everyday spending (category things). */
  tags?: CategoryTags;
}

export const NOBODY: Matcher = { test: () => false };

export type Who = "me" | "partner";

/** Every field that is set must hold. A rule with no fields matches every row. */
export interface When {
  /** The account is (true) or is not (false) a joint account. */
  joint?: boolean;
  account?: string;
  /** "in": money arriving (amount above 0). "out": everything else. */
  direction?: "in" | "out";
  bankType?: string[];
  bankTypeNot?: string[];
  /** Regex source, tested on the bank text, always case-insensitive. */
  name?: string;
  notesIncludes?: string;
  currencyNot?: string;
  /** The name matches all of these people / at least one of them. */
  mentionsAll?: Who[];
  mentionsAny?: Who[];
  /** What the bank wrote beside the line names at least one of them (a transfer service puts its own name in the text). */
  notesMention?: Who[];
  /** The row's notes are exactly this (e.g. a pocket: "Revolut Savings"). */
  notesIs?: string;
}

export interface Then {
  kind: Kind;
  /** A category, or "@merchant" to look it up from the pack's merchant categories. */
  category?: string;
  /**
   * Move only, where the money went: an account, "person", "@account" (the row's own account: a currency
   * exchange) or "@savings" (look it up from the pack's savings accounts).
   */
  to?: string;
  /** true; or a condition: no merchant category found, no category or a payment to a person, no amount in your home currency. */
  review?: boolean | "noCategory" | "noCategoryOrTransfer" | "noHomeAmount";
  note?: string;
  share?: number;
  /** "negate": money the bank shows as coming in is, for you, money out. */
  amount?: "negate";
  /** Not yours at all: the row is not kept. */
  skip?: boolean;
  /** What the row is about when it is money with a person, not a shop (see `About`). */
  about?: About;
}

/**
 * Money with a person rather than a shop. tally never files these on its own and asks its own question:
 * "person-out" (paid to someone close: a shared cost or a gift?), "person-in" (money from someone: paid
 * back, a refund, a gift?), "settlement" (a shared account paid one of you back for a shared bill; its
 * other side may not be imported).
 */
export type About = "person-out" | "person-in" | "settlement";

export interface Rule {
  id: string;
  /** One line on why this rule exists, shown with the decision. */
  why?: string;
  when: When;
  then: Then;
}

const WHEN_FIELDS: Record<keyof When, true> = {
  joint: true, account: true, direction: true, bankType: true, bankTypeNot: true, name: true, notesIncludes: true,
  currencyNot: true, mentionsAll: true, mentionsAny: true, notesMention: true, notesIs: true,
};
const THEN_FIELDS: Record<keyof Then, true> = { kind: true, category: true, to: true, review: true, note: true, share: true, amount: true, skip: true, about: true };

/** Throws when this text is not a regular expression. `what` names the rule in the message. */
export function checkPattern(pattern: string, what: string): void {
  try {
    new RegExp(pattern, "i");
  } catch {
    throw new Error(`${what}: "${pattern}" is not a valid pattern (a regular expression; put a \\ before characters like ( or *)`);
  }
}

/**
 * Throws on a rule that can't do what it says, before it is saved: a misspelled condition would be ignored, so
 * the rule would match every line, and a broken pattern would stop every rule after it.
 */
export function checkRule(r: Rule): void {
  const what = `Rule "${r.id}"`;
  const unknown = (o: object | undefined, known: object) => Object.keys(o ?? {}).filter((k) => !(k in known));
  const when = unknown(r.when, WHEN_FIELDS);
  if (when.length) throw new Error(`${what}: unknown condition ${when.join(", ")} (use ${Object.keys(WHEN_FIELDS).join(", ")})`);
  const then = unknown(r.then, THEN_FIELDS);
  if (then.length) throw new Error(`${what}: unknown result ${then.join(", ")} (use ${Object.keys(THEN_FIELDS).join(", ")})`);
  if (!["Spend", "Earn", "Move"].includes(r.then?.kind)) throw new Error(`${what}: then.kind must be Spend, Earn or Move`);
  if (r.when?.direction !== undefined && r.when.direction !== "in" && r.when.direction !== "out") throw new Error(`${what}: direction must be "in" or "out"`);
  if (r.then.share !== undefined && !(r.then.share >= 0 && r.then.share <= 1)) throw new Error(`${what}: share must be a number from 0 to 1`);
  if (r.when?.name !== undefined) checkPattern(r.when.name, what);
}

export interface Decision {
  kind: Kind;
  category?: string | null;
  to?: string | null;
  review?: boolean;
  note?: string;
  share?: number;
  amount?: number;
  skip?: boolean;
  about?: About;
  /** The category is only the guess of your word lists (`categories`): a rule for the shop itself knows better. */
  guessed?: true;
  /** Which rule decided. */
  ruleId: string;
}

const cache = new Map<string, RegExp>();
const re = (src: string) => cache.get(src) ?? cache.set(src, new RegExp(src, "i")).get(src)!;

export function categorize(name: string, know: Pick<Know, "categories">): string | null {
  for (const [pattern, cat] of know.categories) if (re(pattern).test(name)) return cat;
  return null;
}

/** A matcher from the bank names of the people with this relation. */
export const namesMatcher = (aliases: string[], hit: (text: string, alias: string) => boolean): Matcher =>
  aliases.length ? { test: (text) => aliases.some((a) => hit(text, a)) } : NOBODY;

export function matches(w: When, r: Pick<RawRow, "account" | "amount" | "bankType" | "name" | "notes" | "currency">, k: Pick<Know, "me" | "partner">, joint: boolean): boolean {
  if (w.joint !== undefined && w.joint !== joint) return false;
  if (w.account !== undefined && w.account !== r.account) return false;
  if (w.direction !== undefined && (w.direction === "in") !== r.amount > 0) return false;
  if (w.bankType && !w.bankType.includes(r.bankType)) return false;
  if (w.bankTypeNot && w.bankTypeNot.includes(r.bankType)) return false;
  if (w.name !== undefined && !re(w.name).test(r.name)) return false;
  if (w.notesIncludes !== undefined && !r.notes?.includes(w.notesIncludes)) return false;
  if (w.notesIs !== undefined && (r.notes ?? "") !== w.notesIs) return false;
  if (w.currencyNot !== undefined && r.currency === w.currencyNot) return false;
  const who = (x: Who, text = r.name) => (x === "me" ? k.me : k.partner).test(text);
  if (w.mentionsAll && !w.mentionsAll.every((x) => who(x))) return false;
  if (w.mentionsAny && !w.mentionsAny.some((x) => who(x))) return false;
  if (w.notesMention && !w.notesMention.some((x) => who(x, r.notes ?? ""))) return false;
  return true;
}

/** The savings account a text names (your savings rules), or null. */
export const namedSavings = (text: string, know: Pick<Know, "savings">): string | null => know.savings.find(([pattern]) => re(pattern).test(text))?.[1] ?? null;

/** The savings account a row's text points to; "Savings" when the pack doesn't say which. */
export const savingsAccount = (text: string, know: Pick<Know, "savings">): string => namedSavings(text, know) ?? "Savings";

/** The first matching rule's decision, or null if no rule matches. */
export function decide(r: RawRow, know: Know, joint: boolean): Decision | null {
  for (const rule of know.rules) {
    if (!matches(rule.when, r, know, joint)) continue;
    const t = rule.then;
    const category = t.category === "@merchant" ? categorize(r.name, know) : t.category;
    const review =
      t.review === "noCategory" ? !category
      : t.review === "noCategoryOrTransfer" ? !category || r.bankType === "Transfer"
      : t.review === "noHomeAmount" ? r.amountHome === null
      : t.review;
    const to = t.to === "@account" ? r.account : t.to === "@savings" ? savingsAccount(`${r.name} ${r.notes ?? ""}`, know) : t.to;
    return { kind: t.kind, category, ...(to ? { to } : {}), review, note: t.note, share: t.share, amount: t.amount === "negate" ? -r.amount : undefined, ...(t.skip ? { skip: true } : {}), ...(t.about ? { about: t.about } : {}), ...(t.category === "@merchant" ? { guessed: true as const } : {}), ruleId: rule.id };
  }
  return null;
}
