/**
 * The Source contract (version v1). A source brings bank lines into tally: it knows one bank's file
 * format and nothing about whose money it is. Everything it returns is a RawRow in the bank's own
 * terms (PSD2-style: signed amount, currency, bank text, bank type). Deciding what a row means is the
 * rule pack's job, never the source's, so every judgment stays a rule and keeps its "why".
 *
 * A source's methods start with `do` when they do the work (`doParse`, `doBalances`); the plain fields
 * describe it. Changing the shape of this file means a new version (`specificationVersion`), and the
 * registry keeps working with the old one until nobody uses it.
 */
import type { StatementBalance } from "../core/balances";
import type { Know } from "../core/rule-engine";
import type { RawRow } from "../core/types";

export type SourceSpecificationVersion = "v1";

/** What a source can and cannot do, so a page or a person can tell without reading its code. */
export interface SourceCapabilities {
  /** Reads a file the user downloads from the bank. */
  statement: boolean;
  /** The file says what the balance was at the end, so it can calibrate a balance account. */
  closingBalance: boolean;
  /** Rows can be in a currency other than EUR (with an EUR amount where the bank gives one). */
  multiCurrency: boolean;
  /** Rows carry the bank's own fee. */
  fees: boolean;
  /** One export holds several pockets / products, told apart in the row's notes. */
  pockets: boolean;
}

export interface Source {
  specificationVersion: SourceSpecificationVersion;
  /** Stable id used by the API and the UI, e.g. "revolut". */
  id: string;
  label: string;
  /** The ledger account its rows go into (see the accounts table). */
  account: string;
  capabilities: SourceCapabilities;
  /** Does this file look like mine? Used to pick a source when the user did not say. */
  doDetect?(fileName: string, text: string, know?: Pick<Know, "partner">): boolean;
  /** Turns the bank's file into raw rows. Never classifies. */
  doParse(text: string): RawRow[];
  /** The closing balance(s) the file states, if the source has any. */
  doBalances?(text: string): StatementBalance[];
}

/**
 * Middleware reshapes raw lines before anything else sees them (strip a prefix the bank adds, fix a
 * date format). It must not decide anything: no kind, no category, no share, no dropping a row because
 * of whose it is. Those are rules, so that "why is this row here" and undo stay complete.
 */
export interface SourceMiddleware {
  name: string;
  transformRows(rows: RawRow[]): RawRow[];
}
