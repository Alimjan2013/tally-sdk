/** One-call classification for tests: the first matching rule's decision applied to a row. */
import { classified, decideRow, type Know } from "../../src/core/rules";
import type { LedgerRow, RawRow } from "../../src/core/types";

export const classify = (r: RawRow, know: Know): LedgerRow => classified(r, decideRow(r, know), know);

/** Classifies a batch of bank rows, leaving out the ones a rule says are not yours (`skip`). */
export const classifyAll = (rows: RawRow[], know: Know) =>
  rows.flatMap((r) => {
    const dec = decideRow(r, know);
    return dec.skip ? [] : [classified(r, dec, know)];
  });
