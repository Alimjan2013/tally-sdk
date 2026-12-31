/** The daily allowance of AI calls of one ledger: they all run on the key of whoever runs this tally. */
import type { Db } from "./db";

/** What a call is for. Friends reading a receipt from a shared event's link have an allowance of their own inside the ledger's. */
export type AiUse = "own" | "scan";

/** Takes one call from today's allowance, or says no. */
export async function useAiCall(db: Db, what: AiUse, perDay: number, perDayOfThis = perDay): Promise<boolean> {
  const day = new Date().toISOString().slice(0, 10);
  // One statement counts and takes, so two calls at once can't both take the last one.
  const took = await db.query(
    `insert into ai_calls (day, what, n) select ?, ?, 1
       where (select coalesce(sum(n), 0) from ai_calls where day = ?) < ? and (select coalesce(sum(n), 0) from ai_calls where day = ? and what = ?) < ?
     on conflict (day, what) do update set n = n + 1 returning n`,
    [day, what, day, perDay, day, what, perDayOfThis],
  );
  return took.length > 0;
}
