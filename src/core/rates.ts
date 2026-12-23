import { daysBefore } from "./util";

/** Units of a currency per 1 of your home currency on a day, or null when no rate is known. */
export type RateOn = (currency: string, date: string) => number | null;

/**
 * Exchange rates for these days, in one request (ECB, via frankfurter.dev). A day without a rate (a weekend, a
 * holiday, today before it is published) takes the last one before it. With the service down there are none.
 */
export async function ratesBetween(home: string, days: { currency: string; date: string }[], f: typeof fetch = fetch): Promise<RateOn> {
  if (!days.length) return () => null;
  const symbols = [...new Set(days.map((d) => d.currency))].sort();
  const dates = days.map((d) => d.date).sort();
  let rates: Record<string, Record<string, number>> = {};
  try {
    // Ten days earlier, so the first day has a rate before it whatever the holidays.
    const url = `https://api.frankfurter.dev/v1/${daysBefore(dates[0], 10)}..${dates.at(-1)}?base=${home}&symbols=${symbols.join(",")}`;
    // It answers in well under a second; now and then a request hangs, and a second one gets through.
    const ask = () => f(url, { signal: AbortSignal.timeout(4000) });
    const res = await ask().catch(ask);
    if (!res.ok) throw new Error(String(res.status));
    rates = ((await res.json()) as { rates?: typeof rates }).rates ?? {};
  } catch (e) {
    console.error("exchange rates unavailable", e);
  }
  const published = Object.keys(rates).sort().reverse();
  return (currency, date) => {
    const day = published.find((d) => d <= date && d >= daysBefore(date, 10) && rates[d][currency]);
    return day ? rates[day][currency] : null;
  };
}
