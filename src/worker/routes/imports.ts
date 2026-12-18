import { Hono } from "hono";
import { BANKS, parseStatement, type Bank } from "../../core/parsers";
import { getSource } from "../../sources";
import { detectBank, previewStatement } from "../../core/importer";
import { ingestRows, linkImported } from "../../core/ingest";
import { ingestDeps } from "../ingest";
import { st, type AppType } from "../context";
import { route } from "../route";
import { importRules } from "./rules";

export const importsRoutes = new Hono<AppType>();

// ---------- Bank statement import (the Import page) ----------

const MAX_CSV = 2_000_000;
const MAX_FILES = 20;
type ImportFile = { name: string; text: string; bank?: Bank };

function readFiles(body: any): ImportFile[] | string {
  const files = body?.files;
  if (!Array.isArray(files) || !files.length) return "send { files: [{ name, text }] }";
  if (files.length > MAX_FILES) return `at most ${MAX_FILES} files at once`;
  const out: ImportFile[] = [];
  for (const f of files) {
    if (typeof f?.text !== "string" || typeof f?.name !== "string") return "each file needs a name and text";
    if (f.text.length > MAX_CSV) return `${f.name} is too big`;
    if (f.bank !== undefined && !BANKS.includes(f.bank)) return `unknown bank ${f.bank}`;
    out.push({ name: f.name.slice(0, 200), text: f.text, bank: f.bank });
  }
  return out;
}

/**
 * POST /api/import/preview  body: { files: [{ name, text, bank? }] }
 * Works out the bank of each CSV (unless `bank` is given) and what importing it
 * would do: new rows, rows already in the ledger, rows that will need review,
 * closing balances. Writes nothing.
 */
route(importsRoutes, "post", "/import/preview", { ids: [], body: readFiles }, async (c, files) => {
  const know = await st(c).know();
  const rules = await importRules(c);
  return {
    files: await Promise.all(files.map(async (f) => {
      const bank = f.bank ?? detectBank(f.name, f.text, know);
      if (!bank) return { name: f.name, bank: null, error: "Not a Revolut, Wise or S-Pankki statement CSV." };
      // Already there: the same import id, or the same line from the bank sync.
      const existing = await st(c).rows.alreadyHave(parseStatement(bank, f.text));
      const p = previewStatement(bank, f.text, know, existing, f.name, rules);
      if (!p.total) return { name: f.name, ...p, empty: true };
      return { name: f.name, detected: !f.bank, ...p };
    })),
  };
});

/**
 * POST /api/import/statement  body: { name, text, bank }
 * Imports one statement: new rows only (Import ID skips the ones already there),
 * and saves the closing balance as a snapshot. One file per call keeps each
 * request small; call /api/import/finish after the last one.
 */
route(importsRoutes, "post", "/import/statement", { ids: [], body: (b) => readFiles({ files: [b] }) }, async (c, files) => {
  const f = files[0];
  if (!f.bank) throw new Error("bank is required");
  const raw = parseStatement(f.bank, f.text);
  const { summary: _s, ...result } = (await ingestRows(ingestDeps(c.env), raw, { closing: getSource(f.bank)?.doBalances?.(f.text) ?? [] })) as any;
  return result;
});

/**
 * POST /api/import/finish  body: { from: "YYYY-MM-DD" }
 * After the files are in: links own-account transfers from a few days before
 * the earliest imported date, and links receipts that were waiting for a bank row.
 */
route(
  importsRoutes,
  "post",
  "/import/finish",
  { ids: [], body: (b) => (typeof b?.from === "string" && /^\d{4}-\d{2}-\d{2}$/.test(b.from) ? { from: b.from as string } : "from (YYYY-MM-DD) is required") },
  (c, { from }) => linkImported(ingestDeps(c.env), from),
);
