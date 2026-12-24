/**
 * Architecture rules that used to live as prose in AGENTS.md. If one fails, the message says what to do instead.
 * (Rules that need judgment, like "no personal knowledge in code", stay in AGENTS.md.)
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { MIGRATIONS } from "../src/core/db/migrations";

const SDK = join(__dirname, "..");
const ROOT = SDK;
const walk = (dir: string, ext: RegExp): string[] =>
  readdirSync(dir).flatMap((n) => {
    if (n === "node_modules" || n === ".git") return [];
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p, ext) : ext.test(n) ? [p] : [];
  });
const read = (p: string) => readFileSync(p, "utf8");
const rel = (p: string) => relative(ROOT, p);
const sdkSrc = walk(join(SDK, "src"), /\.tsx?$/);
const lines = (files: string[], re: RegExp) => files.flatMap((f) => read(f).split("\n").flatMap((l, i) => (re.test(l) ? [`${rel(f)}:${i + 1}`] : [])));

describe("layers", () => {
  it("the SDK has no UI: no React, no JSX, no app imports", () => {
    expect(walk(join(SDK, "src"), /\.tsx$/).map(rel), "UI belongs in the app that uses the SDK").toEqual([]);
    expect(lines(sdkSrc, /from ["'](react|react-dom)(\/|["'])|from ["'][^"']*apps\//), "UI belongs in the app that uses the SDK").toEqual([]);
  });

  it("optional plugins are imported only by worker/api.ts (and by each other)", () => {
    const hits = sdkSrc.filter((f) => !rel(f).startsWith("src/plugins/") && !/^src\/(index|worker)\.ts$|worker\/api\.ts$/.test(rel(f))).flatMap((f) => lines([f], /from ["'][^"']*\/plugins\//));
    expect(hits, "the core must not depend on a plugin; wire it in worker/api.ts (or re-export its types from src/index.ts)").toEqual([]);
  });

  it("a shared event's tables are read only by the group code: a friend's cost never reaches the ledger, reports or mirror", () => {
    const allowed = /core\/db\/(groups|migrations|backup)\.ts|worker\/routes\/(groups|share)\.ts|core\/steps\/groups\.ts/;
    const hits = sdkSrc.filter((f) => !allowed.test(rel(f))).flatMap((f) => lines([f], /\b(group_members|group_costs|group_payments|group_log|event_links)\b/));
    expect(hits, "only core/db/groups.ts, the group step and the share routes touch group_* tables; the bank row stays the only thing that counts").toEqual([]);
  });

  it("only core/ai.ts talks to an AI model, so personal details are masked in every request", () => {
    const hits = sdkSrc.filter((f) => rel(f) !== "src/core/ai.ts").flatMap((f) => lines([f], /api\.openai\.com|createOpenAI|@ai-sdk\/|from ["']ai["']/));
    expect(hits, "ask through askObject or askChoices (core/ai.ts): they swap names, numbers and addresses for placeholders").toEqual([]);
  });

  it("rootDb (every user's data) is used only by migrations, backup, users, demo reset, the Worker entry and the share page", () => {
    // routes/share.ts only reaches the database as the tally_guest role (resolveShare, asGuest): one event, nothing else.
    const allowed = /worker\/(api|entry|routes\/share)\.ts|core\/db\/client\.ts|scripts\//;
    const hits = sdkSrc.filter((f) => !allowed.test(rel(f))).flatMap((f) => lines([f], /\brootDb\(/));
    expect(hits, "use dbFor(env) / storeFor(env) / forUser(env, id)").toEqual([]);
  });
});

describe("public API", () => {
  // Value imports only: `import type` and `export type` are erased and load nothing at runtime.
  const valueImports = (file: string) =>
    [...read(file).matchAll(/^(?:import|export)\s+(?!type\b)([^;]*?)\s+from\s+["']([^"']+)["']/gm)]
      .filter((m) => !/^\{[^}]*\}$/.test(m[1].trim()) || m[1].trim().slice(1, -1).split(",").some((x) => x.trim() && !x.trim().startsWith("type ")))
      .map((m) => m[2]);
  const resolveTs = (from: string, spec: string) => {
    const base = join(from, "..", spec);
    for (const c of [`${base}.ts`, join(base, "index.ts")]) try { if (statSync(c).isFile()) return c; } catch {}
    return base;
  };
  /** What an entry must not load, however deep. */
  const loads = (entry: string, internal: RegExp) => {
    const seen = new Set<string>();
    const bad: string[] = [];
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const spec of valueImports(file)) {
        if (!spec.startsWith(".")) { bad.push(`${rel(file)} imports ${spec}`); continue; }
        const target = resolveTs(file, spec);
        if (internal.test(rel(target))) bad.push(`${rel(file)} imports ${rel(target)}`);
        visit(target);
      }
    };
    visit(join(SDK, entry));
    return bad;
  };
  it("the main entry (src/index.ts) loads nothing a browser can't run", () => {
    expect(loads("src/index.ts", /\/(db|worker|bank|plugins)\/|^src\/auth\.ts$/), "export it as a type, or from src/worker.ts").toEqual([]);
  });
  it("sign-in (src/auth.ts) stands alone: no framework, no database, no money code", () => {
    expect(loads("src/auth.ts", /./), "whatever needs more than the web's own Request and Response belongs in the Worker").toEqual([]);
    expect(lines([join(SDK, "src/auth.ts")], /^import /)).toEqual([]);
  });
});

describe("data rules", () => {
  it("a judgment is never updated or deleted, except to undo it", () => {
    const all = [...sdkSrc, ...walk(join(SDK, "scripts"), /\.ts$/)];
    const hits = lines(all, /delete\s+from\s+judgments|update\s+judgments\s+set(?![^"'`]*undone_at)/i);
    expect(hits, "add a new judgment, or use undoJudgment / undoBatch").toEqual([]);
  });

  // Ratchet: this number may only go down. Ask through isExpense, isPayback, isSaving, isTransfer, isExchange (core/report.ts).
  const KIND_COMPARES_ALLOWED = 25;
  it("kinds are not compared as strings outside core/report.ts", () => {
    const files = sdkSrc.filter((f) => !rel(f).endsWith("core/report.ts"));
    const hits = lines(files, /(?<!data)\.kind\s*[!=]==?\s*["'](Spend|Earn|Move)["']/);
    expect(hits.length, `new string comparisons: ${hits.join(", ")}`).toBeLessThanOrEqual(KIND_COMPARES_ALLOWED);
  });
});

describe("money", () => {
  it("what a row cost you is myAmount (amount x share), never hand-rolled", () => {
    const files = sdkSrc.filter((f) => !rel(f).endsWith("core/report.ts"));
    const hits = lines(files, /amountHome\s*\*\s*[\w.]*share|share\s*\*\s*[\w.]*amountHome/);
    expect(hits, "use myAmount(t) from core/report.ts").toEqual([]);
  });
});

describe("migrations", () => {
  for (const [f, text] of Object.entries(MIGRATIONS))
    it(`${f} is additive and records its version`, () => {
      const sql = text.replace(/--.*$/gm, "");
      expect(sql, "migrations must be additive (old code keeps working until the new one is live)").not.toMatch(/\b(drop\s+(table|column|schema)|truncate|delete\s+from)\b/i);
      expect(sql, "end by recording the version so two starting Workers can repeat it").toContain(`insert into schema_migrations (version) values ('${f}') on conflict do nothing`);
    });
});

describe("docs match the repo", () => {
  const scripts = new Set(Object.keys(JSON.parse(read(join(ROOT, "package.json"))).scripts));
  const docs = ["README.md", "AGENTS.md", ...readdirSync(join(ROOT, "docs")).map((f) => `docs/${f}`)];
  for (const doc of docs)
    it(`${doc}: every "bun run X" is a real script`, () => {
      const used = [...read(join(ROOT, doc)).matchAll(/bun run ([\w:-]+)/g)].map((m) => m[1]);
      expect(used.filter((s) => !scripts.has(s))).toEqual([]);
    });
  it("every path in backticks in the docs that looks like a repo file exists", () => {
    const missing: string[] = [];
    for (const doc of docs)
      for (const m of read(join(ROOT, doc)).matchAll(/`((?:src|test|migrations|scripts|\.github)\/[\w./-]+\.(?:ts|tsx|sql|md|sh|yml|css))`/g))
        try { statSync(join(ROOT, m[1])); } catch { missing.push(`${doc}: ${m[1]}`); }
    expect(missing).toEqual([]);
  });
  it("every link between the docs goes to a file, and a heading, that exists", () => {
    const broken: string[] = [];
    for (const doc of docs)
      for (const [, path, anchor] of read(join(ROOT, doc)).matchAll(/\]\((?!https?:)([^)#]*)#?([^)]*)\)/g)) {
        const target = path ? join(ROOT, dirname(doc), path) : join(ROOT, doc);
        if (!existsSync(target)) { broken.push(`${doc}: ${path}`); continue; }
        // GitHub's anchor for a heading: lower case, no punctuation, spaces to dashes.
        const anchors = [...read(target).matchAll(/^#+ (.+)$/gm)].map((m) => m[1].toLowerCase().replace(/[^\w\s-]/g, "").replace(/\s/g, "-"));
        if (anchor && !anchors.includes(anchor)) broken.push(`${doc}: ${path}#${anchor}`);
      }
    expect(broken).toEqual([]);
  });
});

describe("sources", () => {
  it("every registered source has a test in test/sources.test.ts", async () => {
    const { STATEMENT_SOURCES } = await import("../src/sources/statements");
    const t = read(join(SDK, "test/sources.test.ts"));
    expect(STATEMENT_SOURCES.filter((s) => !t.includes(`"${s.id}"`)).map((s) => s.id)).toEqual([]);
  });
});
