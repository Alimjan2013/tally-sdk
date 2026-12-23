/** The CSV statements tally reads: Revolut (personal and joint), Wise, S-Pankki, the bills of Alipay and WeChat Pay, and China Merchants Bank's PDFs. */
import type { StatementBalance } from "../core/balances";
import { parseCsv } from "../core/csv";
import { parseRevolut } from "../core/parsers/revolut";
import { parseSPankki } from "../core/parsers/spankki";
import { parseWise } from "../core/parsers/wise";
import { cmbCardLeftOut, cmbCardPeriod, isCmbCard, parseCmbCard } from "../core/parsers/cmb-card";
import { cmbPeriod, isCmb, parseCmb } from "../core/parsers/cmb";
import { isAlipay, isWechat, parseAlipay, parseWechat, WALLET_ACCOUNT, WALLET_CURRENCY, walletPeriod } from "../core/parsers/wallets";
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

/** The Balance column is the Current account only (Flexible Cash Funds and other products are pockets). */
function revolutBalance(account: string, text: string): StatementBalance[] {
  let last: Record<string, string> | null = null;
  for (const r of parseCsv(text)) {
    if (r["State"] !== "COMPLETED" || r["Product"] !== "Current" || r["Currency"] !== "EUR" || r["Balance"] === "") continue;
    if (!last || r["Completed Date"] >= last["Completed Date"]) last = r;
  }
  if (!last || !Number.isFinite(Number(last["Balance"]))) return [];
  return [{ account, date: last["Completed Date"].slice(0, 10), balance: Number(last["Balance"]), currency: "EUR" }];
}

/** "22-11-2026 20:28:02.492" -> "2026-11-22 20:28:02.492" */
const wiseTime = (s: string) => {
  const [d, t = ""] = s.split(" ");
  return `${d.split("-").reverse().join("-")} ${t}`;
};

/** Wise sends one file per currency: the EUR file's latest Running Balance is the account's. */
function wiseBalance(text: string): StatementBalance[] {
  let last: Record<string, string> | null = null;
  for (const r of parseCsv(text)) {
    if (!r["Date Time"] || r["Running Balance"] === undefined || r["Running Balance"] === "") continue;
    if (!last || wiseTime(r["Date Time"]) >= wiseTime(last["Date Time"])) last = r;
  }
  if (!last || last["Currency"] !== "EUR") return [];
  return [{ account: "Wise", date: wiseTime(last["Date Time"]).slice(0, 10), balance: Number(last["Running Balance"].replace(/,/g, "")), currency: "EUR" }];
}

const revolutCaps = { statement: true, closingBalance: true, multiCurrency: true, fees: true, pockets: true };

const wallet = { specificationVersion: "v1" as const, account: WALLET_ACCOUNT, currency: WALLET_CURRENCY, doPeriod: walletPeriod, capabilities: { statement: true, closingBalance: false, multiCurrency: false, fees: false, pockets: false } };

export const STATEMENT_SOURCES: Source[] = [
  {
    specificationVersion: "v1", id: "revolut", label: "Revolut", account: "Revolut", capabilities: revolutCaps,
    doDetect: (fileName, text, know) => isRevolut(text) && !isJointRevolut(fileName, text, know),
    doParse: (text) => parseRevolut(text, "Revolut"),
    doBalances: (text) => revolutBalance("Revolut", text),
  },
  {
    specificationVersion: "v1", id: "revolut-joint", label: "Revolut Joint", account: "Revolut Joint", capabilities: { ...revolutCaps, pockets: false },
    doDetect: (fileName, text, know) => isRevolut(text) && isJointRevolut(fileName, text, know),
    doParse: (text) => parseRevolut(text, "Revolut Joint"),
    doBalances: (text) => revolutBalance("Revolut Joint", text),
  },
  {
    specificationVersion: "v1", id: "wise", label: "Wise", account: "Wise",
    capabilities: { statement: true, closingBalance: true, multiCurrency: true, fees: true, pockets: false },
    doDetect: (_f, text) => /TransferWise ID/i.test(header(text)),
    doParse: parseWise,
    doBalances: wiseBalance,
    // "Wise EUR", "Wise DKK": the currency from the file, or from its name when it has no rows.
    doLabel: (text, fileName) => {
      const cur = parseCsv(text).find((r) => r["Currency"])?.["Currency"] ?? fileName.match(/_([A-Z]{3})_/)?.[1];
      return cur ? `Wise ${cur}` : "Wise";
    },
  },
  {
    specificationVersion: "v1", id: "spankki", label: "S-Pankki", account: "S-Pankki",
    capabilities: { statement: true, closingBalance: false, multiCurrency: false, fees: false, pockets: false },
    doDetect: (_f, text) => {
      // Its own words only (or the scan format's amount_eur): "Date, Amount" is any bank's file. The reader takes commas.
      const cols = header(text).toLowerCase();
      return /(^|,)"?(date|päivämäärä|kirjauspäivä|pvm)/.test(cols) && /(^|,)"?(amount_eur|summa|määrä)/.test(cols);
    },
    doParse: parseSPankki,
  },
  { ...wallet, id: "alipay", label: "支付宝 Alipay", doDetect: (_f, text) => isAlipay(text), doParse: parseAlipay },
  { ...wallet, id: "wechat", label: "微信支付 WeChat Pay", doDetect: (_f, text) => isWechat(text), doParse: parseWechat },
  { ...wallet, id: "cmb", label: "招商银行 China Merchants Bank", doPeriod: cmbPeriod, doDetect: (_f, text) => isCmb(text), doParse: parseCmb },
  { ...wallet, id: "cmb-card", label: "招商银行信用卡 CMB credit card", doPeriod: cmbCardPeriod, doLeftOut: cmbCardLeftOut, monthly: true, doDetect: (_f, text) => isCmbCard(text), doParse: parseCmbCard },
];
