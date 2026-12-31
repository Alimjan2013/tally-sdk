/**
 * Architecture rules that used to live as prose in AGENTS.md. If one fails, the message says what to do instead.
 * (Rules that need judgment, like "no personal knowledge in code", stay in AGENTS.md.)
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { EVENT, LEDGER } from "../src/sqlite/schema";

const SDK = join(__dirname, "..");
const walk = (dir: string, ext: RegExp): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p, ext) : ext.test(n) ? [p] : [];
  });
const read = (p: string) => readFileSync(p, "utf8");
const rel = (p: string) => relative(SDK, p);
const sdkSrc = walk(join(SDK, "src"), /\.tsx?$/);
const lines = (files: string[], re: RegExp) => files.flatMap((f) => read(f).split("\n").flatMap((l, i) => (re.test(l) ? [`${rel(f)}:${i + 1}`] : [])));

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

describe("layers", () => {
  it("the SDK has no UI: no React, no JSX, no app imports", () => {
    expect(walk(join(SDK, "src"), /\.tsx$/).map(rel), "UI belongs in the app that uses the SDK").toEqual([]);
    expect(lines(sdkSrc, /from ["'](react|react-dom)(\/|["'])|from ["'][^"']*apps\//), "UI belongs in the app that uses the SDK").toEqual([]);
  });

  // Each part and what it may load; types cost nothing and may come from anywhere.
  const MAY: Record<string, RegExp> = {
    core: /^(core|sources)\//,
    sources: /^(core|sources)\//,
    sqlite: /^(core|sqlite)\//,
    server: /^(core|sources|sqlite|server)\/|^auth\.ts$/,
    node: /^(core|sqlite|server|node)\//,
    cloudflare: /^(core|sqlite|server|cloudflare)\//,
    testing: /^(core|sqlite|testing)\//,
    plugins: /^(core|plugins)\//,
  };
  it("each part loads only the parts below it: nothing generic knows a platform, and a platform never knows another", () => {
    const hits = sdkSrc.flatMap((f) => {
      const part = rel(f).split("/")[1]!;
      if (!MAY[part]) return [];
      return valueImports(f).filter((s) => s.startsWith(".")).map((s) => relative(join(SDK, "src"), resolveTs(f, s))).filter((t) => t !== "../package.json" && !MAY[part]!.test(t)).map((t) => `${rel(f)} loads ${t}`);
    });
    expect(hits, "turn it around: the platform or the app passes it in (src/server/platform.ts)").toEqual([]);
  });

  it("only an adapter names its platform's own modules, and only ./node keeps things in the process", () => {
    const generic = sdkSrc.filter((f) => !/^src\/(node|cloudflare)\//.test(rel(f)));
    expect(lines(generic, /from ["'](node:|bun|cloudflare:|@cloudflare\/)|\b(DurableObject\w*|D1Database|R2Bucket|process\.env|Deno\.|Bun\.)/), "ask for it through Platform").toEqual([]);
  });

  it("SQL is written in src/sqlite; the server has a few small questions of its own", () => {
    const allowed = /^src\/(sqlite\/|testing\/|server\/(jobs|shared-events|mcp\/ids|routes\/(receipts|groups|ledger))\.ts$|node\/timers\.ts$)/;
    const hits = sdkSrc.filter((f) => !allowed.test(rel(f))).flatMap((f) => lines([f], /["'`]\s*(select\s.+\sfrom|insert\s+into|update\s+\w+\s+set|delete\s+from)\s/i));
    expect(hits, "add it to the store it belongs to").toEqual([]);
  });

  it("a shared event's own tables are touched only by its own code: a friend's cost never reaches the ledger, reports or mirror", () => {
    const hits = sdkSrc.filter((f) => !/^src\/sqlite\/(event|schema)\.ts$/.test(rel(f))).flatMap((f) => lines([f], /\b(from|join|into|update)\s+(event|members|costs|payments|log|links|scans)\b(?=[^.]*["'`])/));
    expect(hits, "ask the event for it (src/sqlite/event.ts)").toEqual([]);
  });

  it("only core/ai.ts talks to an AI model, so personal details are masked in every request", () => {
    const hits = sdkSrc.filter((f) => rel(f) !== "src/core/ai.ts").flatMap((f) => lines([f], /api\.openai\.com|createOpenAI|@ai-sdk\/|from ["']ai["']/));
    expect(hits, "ask through askObject or askChoices (core/ai.ts): they swap names, numbers and addresses for placeholders").toEqual([]);
  });
});

describe("public API", () => {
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
    expect(loads("src/index.ts", /^src\/(sqlite|server|node|cloudflare|testing|plugins)\/|\/bank\/|^src\/auth\.ts$/), "export it as a type, or from the entry it belongs to").toEqual([]);
  });
  it("sign-in (src/auth.ts) stands alone: no framework, no database, no money code", () => {
    expect(loads("src/auth.ts", /./), "whatever needs more than the web's own Request and Response belongs in ./server").toEqual([]);
    expect(lines([join(SDK, "src/auth.ts")], /^import /)).toEqual([]);
  });
});

describe("data rules", () => {
  it("a judgment is never updated or deleted, except to undo it", () => {
    // Emptying a whole ledger (the demo, a backup put back) names its tables from the schema, not here.
    const hits = lines(sdkSrc, /delete\s+from\s+judgments|update\s+judgments\s+set(?![^"'`]*undone_at)/i);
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

describe("schema steps", () => {
  // A ledger opens with its old rows in it, and a step that ran once never runs again.
  for (const [name, schema] of Object.entries({ LEDGER, EVENT }))
    it(`${name}: every step after the first only adds`, () => {
      for (const step of schema.slice(1)) expect(step.join(";\n"), "add beside it; what is there keeps its rows").not.toMatch(/\b(drop\s+(table|column)|delete\s+from|rename)\b/i);
    });
  it("every table is strict", () => {
    for (const sql of [...LEDGER, ...EVENT].flat().filter((s) => /^\s*create table/i.test(s))) expect(sql).toMatch(/\)\s*(without rowid,\s*)?strict\b/i);
  });
});

describe("docs match the repo", () => {
  const scripts = new Set(Object.keys(JSON.parse(read(join(SDK, "package.json"))).scripts));
  const docs = ["README.md", "AGENTS.md", ...readdirSync(join(SDK, "docs")).map((f) => `docs/${f}`)];
  for (const doc of docs)
    it(`${doc}: every "bun run X" is a real script`, () => {
      const used = [...read(join(SDK, doc)).matchAll(/bun run ([\w:-]+)/g)].map((m) => m[1]);
      expect(used.filter((s) => !scripts.has(s))).toEqual([]);
    });
  it("every path in backticks in the docs that looks like a repo file exists", () => {
    const missing: string[] = [];
    for (const doc of docs)
      for (const m of read(join(SDK, doc)).matchAll(/`((?:src|test|migrations|scripts|\.github)\/[\w./-]+\.(?:ts|tsx|sql|md|sh|yml|css))`/g))
        try { statSync(join(SDK, m[1])); } catch { missing.push(`${doc}: ${m[1]}`); }
    expect(missing).toEqual([]);
  });
  it("every link between the docs goes to a file, and a heading, that exists", () => {
    const broken: string[] = [];
    for (const doc of docs)
      for (const [, path, anchor] of read(join(SDK, doc)).matchAll(/\]\((?!https?:)([^)#]*)#?([^)]*)\)/g)) {
        const target = path ? join(SDK, dirname(doc), path) : join(SDK, doc);
        if (!existsSync(target)) { broken.push(`${doc}: ${path}`); continue; }
        // GitHub's anchor for a heading: lower case, no punctuation, spaces to dashes.
        const anchors = [...read(target).matchAll(/^#+ (.+)$/gm)].map((m) => m[1].toLowerCase().replace(/[^\w\s-]/g, "").replace(/\s/g, "-"));
        if (anchor && !anchors.includes(anchor)) broken.push(`${doc}: ${path}#${anchor}`);
      }
    expect(broken).toEqual([]);
  });
});
