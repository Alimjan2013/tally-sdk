/**
 * Home-currency values (core/currency.ts; EUR in the examples below) for bank lines in another currency. A bank that keeps several currencies (Wise) shows money
 * converted into a currency and then spent or sent from it: "Converted 100.00 EUR to 745.00 DKK (fee: 0.50 EUR)"
 * on the EUR account, then lines in DKK on the DKK account. What a DKK line cost you is the euros that bought
 * that DKK, taken first in, first out: each conversion is a lot (the DKK it bought, the euros it took less its
 * fee, which is a row of its own), and each line out uses up the oldest lot first. The line that empties a lot
 * takes what is left of its euros, so a lot spent in full adds up to exactly what it cost.
 *
 * Nothing is guessed: a line that needs DKK tally has no record of buying (no conversion, or money in from
 * somewhere else) keeps no EUR value and waits for review. Values are worked out again on every run from all
 * the lines, so a conversion that arrives late corrects them; a value you set yourself is kept.
 * An account you keep in another currency (a bank account abroad: its own currency is not your home currency) is
 * lived in, not bought for: its lines are worth that day's exchange rate instead (ECB, the last one published).
 * A line keeps the value it got; one that found no rate waits and is tried again on the next run.
 *
 * The value is a judgment (field "eur", the name it had when tally only counted euros; it holds your home
 * currency): the fact stays as the bank sent it.
 */
import { r2 } from "./util";
import { DEFAULT_CURRENCY, homeCurrency } from "./currency";
import { judge, type Loaded } from "./view";
import type { Change } from "./store";
import { accountsFrom } from "./know";
import { ratesBetween } from "./rates";
import type { StepContext } from "./steps/context";
import { REMOVED, type Fact } from "./project";

export const CONVERSION = /\bconverted ([\d,.]+) ([a-z]{3}) to ([\d,.]+) ([a-z]{3})\b/i;
const num = (s: string) => Number(s.replace(/,/g, ""));
const EPS = 0.005;
const currencyOf = (f: Fact, home: string) => (f.data.origCurrency ?? home).toUpperCase();

interface Lot {
  date: string;
  qty: number;
  /** Euros the lot cost; null when tally doesn't know (money in that wasn't bought from euros). */
  eur: number | null;
}

type Step =
  | { at: 0; date: string; lot: Lot }
  | { at: 1; date: string; f: Fact; bought: number } // the receiving side of a conversion
  | { at: 2 | 3; date: string; f: Fact; qty: number }; // other money in (2), money out (3)

/** For each line in another currency: the EUR value its conversions give it, or null when they don't. */
export function foreignValues(facts: Fact[], known: (f: Fact) => number | null, home = DEFAULT_CURRENCY): Map<string, number | null> {
  const byPool = new Map<string, Step[]>();
  const add = (f: Fact, cur: string, s: Step) => {
    const key = `${f.account}|${cur}`;
    byPool.set(key, [...(byPool.get(key) ?? []), s]);
  };
  for (const f of facts) {
    if (f.type !== "bank") continue;
    const cur = currencyOf(f, home);
    const m = CONVERSION.exec(f.data.bankText ?? "");
    if (cur === home) {
      // A conversion out of your home currency: what left, less the fee (it has its own row).
      if (m && f.amount != null && f.amount < 0 && m[2].toUpperCase() === home)
        add(f, m[4].toUpperCase(), { at: 0, date: f.date, lot: { date: f.date, qty: num(m[3]), eur: r2(-f.amount - Number(f.data.fee ?? 0)) } });
      continue;
    }
    const amount = f.data.origAmount;
    if (amount == null) continue;
    if (m && amount > 0 && m[2].toUpperCase() === home && m[4].toUpperCase() === cur) add(f, cur, { at: 1, date: f.date, f, bought: num(m[3]) });
    else add(f, cur, { at: amount > 0 ? 2 : 3, date: f.date, f, qty: Math.abs(amount) });
  }

  const out = new Map<string, number | null>();
  for (const steps of byPool.values()) {
    steps.sort((a, b) => a.date.localeCompare(b.date) || a.at - b.at || ("f" in a && "f" in b ? (a.f.externalId ?? a.f.id).localeCompare(b.f.externalId ?? b.f.id) : 0));
    const lots: Lot[] = [];
    const all: Lot[] = [];
    for (const s of steps) {
      if (s.at === 0) {
        lots.push({ ...s.lot });
        all.push(s.lot);
      } else if (s.at === 1) {
        // Worth what its conversion took (the same day, the same amount bought). It adds nothing: the lot is that DKK.
        const lot = all.find((l) => l.date === s.date && Math.abs(l.qty - s.bought) < EPS);
        out.set(s.f.id, lot?.eur ?? null);
      } else if (s.at === 2) {
        const eur = known(s.f);
        lots.push({ date: s.date, qty: s.qty, eur });
        out.set(s.f.id, eur);
      } else {
        let need = s.qty;
        let eur: number | null = 0;
        while (need > EPS && lots.length) {
          const lot = lots[0];
          const take = Math.min(need, lot.qty);
          const part = lot.eur == null ? null : take >= lot.qty - EPS ? lot.eur : r2((lot.eur * take) / lot.qty);
          eur = eur == null || part == null ? null : eur + part;
          lot.qty -= take;
          if (lot.eur != null && part != null) lot.eur = r2(lot.eur - part);
          need -= take;
          if (lot.qty <= EPS) lots.shift();
        }
        // A line the bank already valued keeps that value, and still uses up its DKK.
        out.set(s.f.id, known(s.f) ?? (need > EPS || eur == null ? null : -r2(eur)));
      }
    }
  }
  return out;
}

/** The value step: an "eur" judgment for each line whose worked-out value changed (one decision each). */
export async function valueStep(l: Loaded, ctx: Pick<StepContext, "id"> & { fetch?: typeof fetch }) {
  const home = homeCurrency(l.core.things);
  const facts = l.core.facts.filter((f) => l.current("fact", f.id, "ignore")?.value !== REMOVED);
  const abroad = new Map(accountsFrom(l.core.things).filter((a) => a.currency !== home).map((a) => [a.name, a.currency]));
  const byRate = (f: Fact) => f.type === "bank" && f.amount == null && f.data.origAmount != null && !!f.account && abroad.get(f.account) === currencyOf(f, home);
  const valueOf = (f: Fact) => l.current("fact", f.id, "eur");

  const values = foreignValues(facts.filter((f) => !byRate(f)), (f) => f.amount ?? (valueOf(f)?.by === "you" ? valueOf(f)!.value : null), home);
  // Only lines with no value yet ask for a rate, so a run with nothing new asks for none.
  const waiting = facts.filter((f) => byRate(f) && valueOf(f)?.value == null);
  const rateOn = await ratesBetween(home, waiting.map((f) => ({ currency: currencyOf(f, home), date: f.date })), ctx.fetch);
  for (const f of facts) {
    if (!byRate(f)) continue;
    const rate = rateOn(currencyOf(f, home), f.date);
    values.set(f.id, valueOf(f)?.value ?? (rate == null ? null : r2(f.data.origAmount / rate)));
  }

  const out = { valued: 0, changed: 0, noValue: 0 };
  const changes: Change[][] = [];
  for (const f of facts) {
    if (f.type !== "bank" || f.amount != null || !values.has(f.id)) continue;
    const eur = values.get(f.id)!;
    if (eur == null) out.noValue++;
    else out.valued++;
    const now = valueOf(f);
    if (now?.by === "you") continue;
    if ((now?.value ?? null) === null ? eur === null : eur !== null && Math.abs(now!.value - eur) < EPS) continue;
    out.changed++;
    const cur = currencyOf(f, home);
    const reason = eur == null ? `No conversion into ${cur} covers this line` : byRate(f) ? `${cur} at that day's exchange rate` : `What the ${cur} cost when you converted it`;
    changes.push([judge({ id: f.id, field: "eur", value: eur, by: "transfer", batch: ctx.id(), confidence: eur == null ? null : 1, reason })]);
  }
  return { summary: out, changes };
}
