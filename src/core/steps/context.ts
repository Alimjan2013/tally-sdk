/** What every step gets besides the core: the day, and a maker of ids (a counter in tests, random UUIDs otherwise). */
export interface StepContext {
  /** Today, "YYYY-MM-DD". */
  today: string;
  id: () => string;
}

export const stepContext = (o: Partial<StepContext> = {}): StepContext => ({
  today: o.today ?? new Date().toISOString().slice(0, 10),
  id: o.id ?? (() => crypto.randomUUID()),
});
