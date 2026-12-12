/** A source with fixed rows, for tests. */
import type { StatementBalance } from "../../src/core/balances";
import type { RawRow } from "../../src/core/types";
import type { Source, SourceCapabilities } from "../../src/spec/source";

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
