import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The examples are what a newcomer copies first: each runs as a user would run it (bun, package imports)
// and must print the right money. The README shows the first one as it is and links the others (checked below).
const run = (name: string) => execFileSync("bun", [`examples/${name}`], { encoding: "utf8", cwd: new URL("..", import.meta.url).pathname });

describe("examples", () => {
  it("quick-start: two accounts to a month, own transfers paired, money in from a friend waits", () => {
    const out = run("quick-start.ts");
    expect(out).toContain("own transfers paired: 3");
    expect(out).toContain("October: income 3200, spending 1412.43");
    expect(out).toMatch(/to review: 2026-11-21 MATTI VIRTANEN 30\n$/);
  });

  it("split-bill: a split, a repayment found by name, what is still owed", () => {
    expect(run("split-bill.ts")).toBe("Matti owes you 0.00\nLiisa owes you 30.00\ndinner cost you 30.00 of 90.00\nNovember spending 1318.93\n");
  });

  it("subscriptions: monthly payments, not groceries or savings", () => {
    const out = run("subscriptions.ts");
    expect(out.trim().split("\n").map((l) => l.match(/(\d+\.\d\d)\s+next (\S+)/)!.slice(1))).toEqual([
      ["950.00", "2026-12-02"], ["39.00", "2026-12-07"], ["24.50", "2026-12-20"], ["15.99", "2026-12-05"], ["10.99", "2026-12-12"],
    ]);
  });

  it("the README shows the quick start and its output as they are, and links the other examples", () => {
    const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
    const readme = read("README.md");
    expect(readme).toContain(read("examples/quick-start.ts").trim());
    expect(readme).toContain(run("quick-start.ts").trim());
    for (const name of ["split-bill.ts", "subscriptions.ts"]) expect(readme).toContain(`](examples/${name})`);
  });
});
