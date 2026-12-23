import { getSource, SOURCE_IDS } from "../../sources";
import type { RawRow } from "../types";

/** A source id ("revolut", "wise" ...). Sources are data now: see src/sources. */
export type Bank = string;

export function parseStatement(bank: Bank, text: string): RawRow[] {
  const source = getSource(bank);
  if (!source) throw new Error(`unknown bank ${bank}`);
  return source.doParse(text);
}

export const BANKS: Bank[] = SOURCE_IDS;
