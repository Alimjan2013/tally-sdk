/**
 * @is-ali/tally-sdk/sources: bank lines from files. `csv` reads any bank's CSV with your column map; the
 * presets read Revolut, Wise and S-Pankki statements, and Alipay, WeChat Pay and China Merchants Bank bills, as they come. Safe anywhere, the browser included.
 */
export { csv, guessColumns, type ColumnGuess, type CsvColumns, type UnreadLine } from "./csv";
export { detectSource, getSource, SOURCES } from "./index";
export { parseRevolut } from "../core/parsers/revolut";
export { parseSPankki } from "../core/parsers/spankki";
export { parseAlipay, parseWechat } from "../core/parsers/wallets";
export { parseCmbCard } from "../core/parsers/cmb-card";
export { parseCmb, pdfWords, type PdfWord } from "../core/parsers/cmb";
export { parseWise } from "../core/parsers/wise";
export type { Source, SourceCapabilities } from "../spec/source";
export type { RawRow } from "../core/types";
