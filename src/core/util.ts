/** Small helpers every module used to define for itself: money rounding and day arithmetic. */

/** Round to cents. The `+ 0` turns -0 into 0. */
export const r2 = (n: number) => Math.round(n * 100) / 100 + 0;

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
