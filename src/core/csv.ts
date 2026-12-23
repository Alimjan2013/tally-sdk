/** Minimal RFC 4180 CSV reader: quoted fields, escaped quotes, CRLF. The column names, and the lines with text under them. */
function readCsv(text: string, delimiter: string): { header: string[]; body: string[][] } {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === delimiter) {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  const [header, ...body] = rows.filter((r) => r.some((v) => v.trim() !== ""));
  return { header: (header ?? []).map((h) => h.trim().replace(/^\uFEFF/, "")), body };
}

/** The lines of a CSV by column name. `delimiter` is "," unless given (many banks write ";"). */
export function parseCsv(text: string, delimiter = ","): Record<string, string>[] {
  const { header, body } = readCsv(text, delimiter);
  return body.map((r) => Object.fromEntries(header.map((k, i) => [k, (r[i] ?? "").trim()])));
}

/** The column names in the file's header line. */
export const csvHeader = (text: string, delimiter = ","): string[] => readCsv(text, delimiter).header;

/** The delimiter a file uses: whichever of ",", ";" and tab its header line has most of, outside quotes. */
export function sniffDelimiter(text: string): "," | ";" | "\t" {
  const header = (text.replace(/^\uFEFF/, "").split(/\r?\n/).find((l) => l.trim()) ?? "").replace(/"[^"]*"/g, "");
  const count = (d: string) => header.split(d).length - 1;
  const best = ([";", "\t"] as const).find((d) => count(d) > count(","));
  return best ?? ",";
}
