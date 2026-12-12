/** The CSV statements tally reads: Revolut (personal and joint), Wise and S-Pankki. */
import { statementBalances } from "../core/balances";
import { parseCsv } from "../core/csv";
import { parseRevolut } from "../core/parsers/revolut";
import { parseSPankki } from "../core/parsers/spankki";
import { parseWise } from "../core/parsers/wise";
import type { Know } from "../core/rule-engine";
import type { Source } from "../spec/source";

const header = (text: string) => text.replace(/^﻿/, "").split(/\r?\n/, 1)[0] ?? "";
const isRevolut = (text: string) => !/TransferWise ID/i.test(header(text)) && /Started Date/.test(header(text)) && /\bState\b/.test(header(text));

/**
 * Personal and joint Revolut exports have the same columns. The personal one
 * sends money to the joint account ("Transfer to A & B"); the joint one has
 * the partner moving money in and out.
 */
export function isJointRevolut(fileName: string, text: string, know?: Pick<Know, "partner">): boolean {
  if (/joint|yhteinen/i.test(fileName)) return true;
  const rows = parseCsv(text);
  if (rows.some((r) => / & /.test(r["Description"] ?? ""))) return false;
  if (rows.some((r) => r["Product"] && r["Product"] !== "Current")) return false;
  if (rows.some((r) => /Flexible Cash Funds|investment account/i.test(r["Description"] ?? ""))) return false;
  if (!know) return false;
  const partnerMoves = rows.filter((r) => /^(Transfer|Deposit)$/.test(r["Type"] ?? "") && know.partner.test(r["Description"] ?? "")).length;
  return partnerMoves >= 2;
}

const revolutCaps = { statement: true, closingBalance: true, multiCurrency: true, fees: true, pockets: true };

export const STATEMENT_SOURCES: Source[] = [
  {
    specificationVersion: "v1", id: "revolut", label: "Revolut", account: "Revolut", capabilities: revolutCaps,
    doDetect: (fileName, text, know) => isRevolut(text) && !isJointRevolut(fileName, text, know),
    doParse: (text) => parseRevolut(text, "Revolut"),
    doBalances: (text) => statementBalances("revolut", text),
  },
  {
    specificationVersion: "v1", id: "revolut-joint", label: "Revolut Joint", account: "Revolut Joint", capabilities: { ...revolutCaps, pockets: false },
    doDetect: (fileName, text, know) => isRevolut(text) && isJointRevolut(fileName, text, know),
    doParse: (text) => parseRevolut(text, "Revolut Joint"),
    doBalances: (text) => statementBalances("revolut-joint", text),
  },
  {
    specificationVersion: "v1", id: "wise", label: "Wise", account: "Wise",
    capabilities: { statement: true, closingBalance: true, multiCurrency: true, fees: true, pockets: false },
    doDetect: (_f, text) => /TransferWise ID/i.test(header(text)),
    doParse: parseWise,
    doBalances: (text) => statementBalances("wise", text),
  },
  {
    specificationVersion: "v1", id: "spankki", label: "S-Pankki", account: "S-Pankki",
    capabilities: { statement: true, closingBalance: false, multiCurrency: false, fees: false, pockets: false },
    doDetect: (_f, text) => {
      const cols = header(text).toLowerCase();
      return /(^|,)"?(date|päivämäärä|kirjauspäivä|pvm)/.test(cols) && /(amount|summa|määrä)/.test(cols);
    },
    doParse: parseSPankki,
  },
];
