/** Helpers to build or wrap a source in tests. */
import type { StatementBalance } from "../../src/core/balances";
import type { RawRow } from "../../src/core/types";
import type { Source, SourceCapabilities, SourceMiddleware } from "../../src/spec/source";

/** A source with middleware applied to the rows it parses. Everything else about it is unchanged. */
export function wrapSource(source: Source, ...middleware: SourceMiddleware[]): Source {
  return { ...source, doParse: (text) => middleware.reduce((rows, m) => m.transformRows(rows), source.doParse(text)) };
}

/** A source with fixed rows, for tests. */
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
