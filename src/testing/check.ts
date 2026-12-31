/** One thing that has to hold. `run` throws when it doesn't. */
export interface Case {
  name: string;
  run(): Promise<void>;
}

const sorted = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sorted(x)])) : v;

/** The same value, whatever the order of an object's fields. */
export function same(got: unknown, want: unknown, what: string): void {
  const [a, b] = [JSON.stringify(sorted(got)), JSON.stringify(sorted(want))];
  if (a !== b) throw new Error(`${what}\n  expected ${b}\n  got      ${a}`);
}

export async function fails(work: () => Promise<unknown>, what: string): Promise<void> {
  const failed = await work().then(() => false, () => true);
  if (!failed) throw new Error(`${what}: it was expected to fail, and didn't.`);
}
