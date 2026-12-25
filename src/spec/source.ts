/**
 * The Source contract. A source brings bank lines into tally: it knows one bank's file
 * format and nothing about whose money it is. Everything it returns is a RawRow in the bank's own
 * terms (PSD2-style: signed amount, currency, bank text, bank type). Deciding what a row means is the
 * rule pack's job, never the source's, so every judgment stays a rule and keeps its "why".
 *
 * A source's methods start with `do` when they do the work (`doParse`, `doBalances`); the plain fields
 * describe it.
 */
import type { StatementBalance } from "../core/balances";
import type { Know } from "../core/rule-engine";
import type { RawRow } from "../core/types";

/** Lines of a file that are no new spending, how many and what they come to. */
export interface LeftOut {
  /** Paying a card off. */
  repaid: { lines: number; amount: number };
  /** Parts paid of something bought before. */
  instalments: { lines: number; amount: number };
}

export interface Source {
  /** Stable id used by the API and the UI, e.g. "revolut". */
  id: string;
  label: string;
  /** The ledger account its rows go into (see the accounts table). */
  account: string;
  /** Does this file look like mine? Used to pick a source when the user did not say. */
  doDetect?(fileName: string, text: string, know?: Pick<Know, "partner">): boolean;
  /** Turns the bank's file into raw rows. Never classifies. */
  doParse(text: string): RawRow[];
  /** The closing balance(s) the file states, if the source has any. */
  doBalances?(text: string): StatementBalance[];
  /**
   * For a source that brings its own account: the currency it is in. The account is made on the first import, and
   * its lines count in nothing until you start it (core/start-account.ts).
   */
  currency?: string;
  /** The days the file covers, when it says so (a day with no payments is not a gap). */
  doPeriod?(text: string): { from: string; to: string } | null;
  /** The bank gives one file a month, so a missing month can be told (core/start-account.ts, `missingMonths`). */
  monthly?: boolean;
  /** What `doParse` leaves out of the file on purpose, so the import can say it. */
  doLeftOut?(text: string): LeftOut;
  /** A name for this one file when `label` is not enough (e.g. which currency's file it is). */
  doLabel?(text: string, fileName: string): string;
}
