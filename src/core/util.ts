/** Small helpers every module used to define for itself: money rounding and day arithmetic. */

/** Round to cents. The `+ 0` turns -0 into 0. */
export const r2 = (n: number) => Math.round(n * 100) / 100 + 0;

/** Euros to whole cents, and back. Sums of money are added in whole cents, so the parts always make the total. */
export const toCents = (eur: number) => Math.round(eur * 100);
export const fromCents = (cents: number) => cents / 100 + 0;

/**
 * `whole` cents shared by `weights` (all 0 or more, at least one above 0) in whole cents that add up to
 * exactly `whole`: each gets its rounded-down part, and the cents left over go to the largest remainders.
 */
export function shareCents(whole: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  const sign = whole < 0 ? -1 : 1;
  const exact = weights.map((w) => (Math.abs(whole) * w) / sum);
  const out = exact.map(Math.floor);
  let left = Math.abs(whole) - out.reduce((a, b) => a + b, 0);
  for (const i of exact.map((x, i) => i).sort((a, b) => exact[b] - out[b] - (exact[a] - out[a]) || a - b)) {
    if (left-- <= 0) break;
    out[i]++;
  }
  return out.map((c) => sign * c + 0);
}

/**
 * Money parts rounded for showing under their total, so they still add up to it: `roundParts([10.4, 10.4, 10.4])`
 * is `[11, 10, 10]` (total 31), not `[10, 10, 10]` under 31. `step` is the unit shown (1 = whole euros, 0.01 =
 * cents). The parts add up to the total rounded to `step` (half away from zero); each part is rounded down to a
 * step and the steps left over go to the largest remainders (ties: the earlier part). Parts may be negative.
 */
export function roundParts(parts: number[], step = 1): number[] {
  const unit = Math.round(step * 100);
  if (!(unit > 0)) throw new Error(`roundParts: step must be at least 0.01, got ${step}`);
  const cents = parts.map(toCents);
  const sum = cents.reduce((a, b) => a + b, 0);
  const target = Math.sign(sum) * Math.round(Math.abs(sum) / unit);
  const down = cents.map((c) => Math.floor(c / unit));
  const rest = cents.map((c, i) => c - down[i]! * unit);
  let left = target - down.reduce((a, b) => a + b, 0);
  for (const i of rest.map((_, i) => i).sort((a, b) => rest[b]! - rest[a]! || a - b)) {
    if (left-- <= 0) break;
    down[i]!++;
  }
  return down.map((q) => (q * unit) / 100 + 0);
}

/** The date (YYYY-MM-DD) it is at `now` in a time zone (yours: core/time-zone.ts), or in UTC. */
export const dayOf = (now = new Date(), timeZone?: string | null) => new Intl.DateTimeFormat("en-CA", { timeZone: timeZone ?? "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);

export const DAY = 86_400_000;

/** Is this a day that exists, as YYYY-MM-DD? (2026-02-30 looks like one, but isn't.) */
export const isDay = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(`${v}T00:00:00Z`).toJSON()?.slice(0, 10) === v;

/** `date` (YYYY-MM-DD) moved by `n` days, in UTC. */
export const addDays = (date: string, n: number) => new Date(Date.parse(date) + n * DAY).toISOString().slice(0, 10);
export const daysBefore = (date: string, n: number) => addDays(date, -n);

/** Whole days from `a` to `b` (both YYYY-MM-DD). */
export const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);

/** Same day next month (the 31st becomes the month's last day). */
export function addMonth(d: string, n = 1) {
  const [y, m, day] = d.split("-").map(Number);
  const last = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(day, last))).toISOString().slice(0, 10);
}

/** Nearest whole number; exactly half goes to the even one. */
export function halfEven(x: number): number {
  const f = Math.floor(x);
  const d = x - f;
  if (Math.abs(d - 0.5) < 1e-9) return f % 2 === 0 ? f : f + 1;
  return Math.round(x);
}

/** What a row id looks like. */
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
