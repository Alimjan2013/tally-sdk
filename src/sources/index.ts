/** The sources tally ships with, a lookup by id, file detection, and the helpers to build or wrap one. */
import type { StatementBalance } from "../core/balances";
import type { Know } from "../core/rule-engine";
import type { RawRow } from "../core/types";
import type { Source, SourceCapabilities, SourceMiddleware } from "../spec/source";
import { STATEMENT_SOURCES } from "./statements";

export type { Source, SourceCapabilities, SourceMiddleware } from "../spec/source";

export const SOURCES: Source[] = STATEMENT_SOURCES;
export const SOURCE_IDS = SOURCES.map((s) => s.id);

export const getSource = (id: string | undefined | null): Source | undefined => SOURCES.find((s) => s.id === id);

/** The first source that says the file is its own, or null. Order matters (see statements.ts). */
export function detectSource(fileName: string, text: string, know?: Pick<Know, "partner">, sources: Source[] = SOURCES): Source | null {
  return sources.find((s) => s.doDetect?.(fileName, text, know)) ?? null;
}

/** A source with middleware applied to the rows it parses. Everything else about it is unchanged. */
export function wrapSource(source: Source, ...middleware: SourceMiddleware[]): Source {
  return { ...source, doParse: (text) => middleware.reduce((rows, m) => m.transformRows(rows), source.doParse(text)) };
}

/** A source with fixed rows, for tests and for trying tally without a bank file. */
export function mockSource(opts: { id?: string; account?: string; rows: RawRow[]; balances?: StatementBalance[]; capabilities?: Partial<SourceCapabilities> }): Source {
  return {
    specificationVersion: "v1",
    id: opts.id ?? "mock",
    label: "Mock",
    account: opts.account ?? "Revolut",
    capabilities: { statement: true, closingBalance: !!opts.balances?.length, multiCurrency: false, fees: false, pockets: false, ...opts.capabilities },
    doParse: () => opts.rows,
    doBalances: opts.balances ? () => opts.balances! : undefined,
  };
}
