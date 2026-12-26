/** Monthly backup of the Neon database to R2: one CSV per table under neon/<date>/. */
import type { Db } from "./client";

/** The few R2 methods we use, so tests can pass a fake. */
export interface BackupBucket {
  put(key: string, value: string, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
}

// The truth tables (caches like read_* and monthly_reports can be rebuilt, so they are left out). The net worth of past days can't be: it was worked out with that day's exchange rates.
export const BACKUP_TABLES = ["users", "user_logins", "facts", "judgments", "things", "bank_connections", "bank_accounts", "alerts", "group_members", "group_costs", "group_payments", "group_log", "event_links", "share_scans", "ai_apps", "ai_changes", "net_worth_daily"] as const;

const cell = (v: unknown): string => {
  if (v === null || v === undefined) return "";
  const s = v instanceof Date ? v.toISOString() : typeof v === "object" ? JSON.stringify(v) : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function rowsToCsv(rows: Record<string, unknown>[]): string {
  if (!rows.length) return "";
  const cols = Object.keys(rows[0]);
  return [cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\n") + "\n";
}

export async function backupNeon(db: Db, bucket: BackupBucket, now = new Date()) {
  const date = now.toISOString().slice(0, 10);
  const files: { key: string; rows: number }[] = [];
  for (const table of BACKUP_TABLES) {
    const rows = await db.query(`select * from ${table}`);
    const key = `neon/${date}/${table}.csv`;
    await bucket.put(key, rowsToCsv(rows), { httpMetadata: { contentType: "text/csv; charset=utf-8" } });
    files.push({ key, rows: rows.length });
  }
  return { date, files };
}
