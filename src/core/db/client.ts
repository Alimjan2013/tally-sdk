/**
 * A tiny Postgres client interface, so the same store code runs on Neon (HTTP, in the Worker)
 * and on PGlite (in tests and local scripts).
 */
import { neon } from "@neondatabase/serverless";

export interface Statement {
  text: string;
  params?: unknown[];
}

export interface Db {
  /** The user this Db is seen as (asUser), for caches that must not mix users. */
  user?: string;
  query<T = any>(text: string, params?: unknown[]): Promise<T[]>;
  /** Several statements in one transaction: all or nothing. */
  transaction(statements: Statement[]): Promise<void>;
  /** Several statements in one transaction, with every statement's rows. */
  batch(statements: Statement[]): Promise<any[][]>;
}

/** The first user: owner of everything made before tally had users, and of the API token. */
export const OWNER_ID = "00000000-0000-4000-8000-000000000001";
/** The demo account: made-up rows, open to anyone with ?demo=1, remade every night. */
export const DEMO_ID = "00000000-0000-4000-8000-00000000de00";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The same database as one user sees it. Each query runs in a transaction that first sets
 * tally.user_id and switches to the tally_user role, so Postgres row-level security (migration
 * 0000_schema) only shows and accepts that user's rows, and new rows get the user as owner_id.
 * Both settings are local to the transaction, so nothing leaks from one request to the next.
 */
export function asUser(db: Db, userId: string): Db {
  if (!UUID.test(userId)) throw new Error("bad user id");
  const set: Statement[] = [{ text: "select set_config('tally.user_id', $1, true)", params: [userId] }, { text: "set local role tally_user" }];
  const n = set.length;
  return {
    user: userId,
    query: async (text, params = []) => (await db.batch([...set, { text, params }]))[n]!,
    transaction: async (statements) => void (statements.length && (await db.batch([...set, ...statements]))),
    batch: async (statements) => (await db.batch([...set, ...statements])).slice(n),
  };
}

/** Neon over HTTP: one round trip per query, no connection to keep open (fits Workers). */
export function neonDb(url: string): Db {
  const sql = neon(url);
  const db: Db = {
    query: async (text, params = []) => (await sql.query(text, params as any[])) as any[],
    transaction: async (statements) => {
      if (!statements.length) return;
      await sql.transaction(statements.map((s) => sql.query(s.text, (s.params ?? []) as any[])));
    },
    batch: async (statements) => (await sql.transaction(statements.map((s) => sql.query(s.text, (s.params ?? []) as any[])))) as any[][],
  };
  return db;
}

/** Split a migration file into statements (semicolons inside quoted strings are not supported). */
export function splitSql(file: string): string[] {
  // Split at a ";" that ends a line, but never inside a $tag$ ... $tag$ body (functions, do blocks).
  const out: string[] = [];
  let start = 0;
  let quote: string | null = null;
  const re = /\$[A-Za-z_]*\$|;[ \t]*(?:\r?\n|$)/g;
  for (let m; (m = re.exec(file)); ) {
    if (m[0].startsWith("$")) quote = quote === null ? m[0] : quote === m[0] ? null : quote;
    else if (quote === null) {
      out.push(file.slice(start, m.index));
      start = m.index + m[0].length;
    }
  }
  out.push(file.slice(start));
  return out.map((s) => s.replace(/^\s*--.*$/gm, "").trim()).filter(Boolean);
}

/** The Db interface over PGlite (Postgres in memory or in a local folder), or anything with its query and transaction. */
export function pgliteDb(pg: {
  query(text: string, params?: any[]): Promise<{ rows: unknown[] }>;
  transaction<T>(fn: (tx: { query(text: string, params?: any[]): Promise<{ rows: unknown[] }> }) => Promise<T>): Promise<T>;
}): Db {
  const run = async (statements: Statement[]) => {
    const out: any[][] = [];
    await pg.transaction(async (tx) => {
      for (const s of statements) out.push((await tx.query(s.text, (s.params ?? []) as any[])).rows as any[]);
    });
    return out;
  };
  return {
    query: async (text, params = []) => (await pg.query(text, params as any[])).rows as any[],
    transaction: async (statements) => void (await run(statements)),
    batch: run,
  };
}
