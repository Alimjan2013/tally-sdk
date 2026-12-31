import type { About } from "./rule-engine";
/** An account's name, as in the accounts table. */
export type Account = string;

/**
 * What a row is: money spent (Spend, money back on a Spend row is a refund or a payback), money earned (Earn),
 * or money moved between your own places or to and from a person (Move: never spending or income).
 */
export type Kind = "Spend" | "Earn" | "Move";

/** A Move's other side, when it is not another imported row: a savings or investment account, or a person. */
export const PERSON = "person";

/** One bank line, normalised. Amounts are signed: money out is negative. */
export interface LedgerRow {
  importId: string;
  account: Account;
  /** YYYY-MM-DD */
  date: string;
  name: string;
  amount: number;
  currency: string;
  /** Amount in your home currency (tally.know().currency; the same as amount when the line is in it). */
  amountHome: number | null;
  fee: number;
  /** The bank's own transaction type, e.g. "Card Payment". */
  bankType: string;
  kind: Kind;
  category: string | null;
  /** Move only: the savings or investment account the money went to (or came from), or "person". */
  to?: string | null;
  /** 1 for personal accounts, 0.5 for the joint account. */
  share: number;
  needsReview: boolean;
  notes?: string;
  /** Money with a person, not a shop (the deciding rule's `about`). */
  about?: About;
  /** The card or balance that paid, when the file says so (a wallet's bill pays with several). */
  paidWith?: string;
  /** What was bought, in the shop's words, when the file says it. The model step sends it to the model, so never a name, a message or a number that points to someone. */
  item?: string;
  /**
   * A transfer to or from an account of yours, when the bank says which: the name of an account tally reads, or the last
   * four characters of a number it doesn't know ("…1234"). Never the whole number, and nothing for anyone else's account.
   */
  otherAccount?: string;
  /** Decided by one of your merchant rules (not the importer's own rules). */
  byRule?: boolean;
}

/**
 * A bank line as a source reads it. `amountHome` (the value in your home currency) is only for a bank that
 * gives one itself; leave it out and tally takes `amount` when `currency` is your home currency, else works
 * the value out from your conversions.
 */
export type RawRow = Omit<LedgerRow, "kind" | "category" | "share" | "needsReview" | "amountHome"> & { amountHome?: number | null };
