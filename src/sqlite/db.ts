/**
 * The one thing a database has to do for tally: run SQLite statements, several of them all or nothing. Every platform's
 * driver is a few lines around this (`nodeDb` in ./node, `durableDb` in ./cloudflare), and `test/` runs one contract on all.
 *
 * One database holds one ledger, or one shared event. Nothing in it says whose it is: whoever has the database has all of it.
 */
export type SqlValue = string | number | null;

export interface Statement {
  /** One SQLite statement, with `?` for each value in order. At most 100 of them: Durable Objects take no more. */
  text: string;
  params?: SqlValue[];
}

export interface Db {
  /** The rows of one statement. */
  query<T = any>(text: string, params?: SqlValue[]): Promise<T[]>;
  /** In order, in one transaction: when one fails, none of them happened. The rows of each. */
  batch(statements: Statement[]): Promise<any[][]>;
}

export const MAX_PARAMS = 100;

/** "?, ?, ?" for a list of values. */
export const marks = (values: readonly unknown[]) => values.map(() => "?").join(", ");

/** Runs `run` on the values in groups that fit in one statement, `others` being the values it has besides. */
export async function inGroups<V, T>(values: readonly V[], run: (some: V[]) => Promise<T[]>, others = 0): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < values.length; i += MAX_PARAMS - others) out.push(...(await run(values.slice(i, i + MAX_PARAMS - others))));
  return out;
}

export const json = (v: unknown): string => JSON.stringify(v ?? null);
export const parsed = <T = any>(v: unknown): T => (v == null ? null : JSON.parse(v as string)) as T;
/** Times are text in one format, so they sort and compare as text. */
export const now = () => new Date().toISOString();
