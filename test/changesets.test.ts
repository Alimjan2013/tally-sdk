/** People skim a changelog, so a changeset is one short line. The details go in the pull request, which the line links. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const DIR = join(__dirname, "..", ".changeset");
const MAX = 120;

it(`every changeset is one line of at most ${MAX} characters`, () => {
  const long = readdirSync(DIR)
    .filter((f) => f.endsWith(".md") && f !== "README.md")
    .flatMap((f) => {
      const text = readFileSync(join(DIR, f), "utf8").replace(/^---\n[\s\S]*?---\n?/, "").trim();
      return text.includes("\n") || text.length > MAX ? [`${f}: ${text.length} characters`] : [];
    });
  expect(long, "say only what changed; put the details in the pull request, and a second change in its own changeset").toEqual([]);
});
