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

export const DAY = 86_400_000;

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
