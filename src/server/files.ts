/**
 * Original receipt photos, PDFs and emails, kept in R2 next to the backups.
 * One document = one folder: documents/<user>/<day>/<uuid>/1.jpg, 2.jpg, invoice.pdf, mail.eml.
 * The folder name is the receipt items' file_key, and it says whose document it is. (Older keys have no user, and older
 * emails were one file, documents/<day>/<uuid>.eml: those still work for the user whose receipt names them.)
 */

/** The part of an R2 bucket this file uses (the app build has no Workers types). */
export interface FileBucket {
  put(key: string, data: ArrayBuffer, opts: { httpMetadata: { contentType: string } }): Promise<unknown>;
  head(key: string): Promise<{ size: number } | null>;
  list(opts: { prefix: string; cursor?: string; include: ("httpMetadata" | "customMetadata")[] }): Promise<{
    objects: { key: string; size: number; httpMetadata?: { contentType?: string } }[];
    truncated: boolean;
    cursor?: string;
  }>;
}

export interface StoredFile {
  data: ArrayBuffer;
  type: string;
  /** File name in the folder; numbered by order when missing. */
  name?: string;
}

export interface FileInfo {
  key: string;
  name: string;
  type: string;
  size: number;
}

const EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "application/pdf": "pdf",
  "message/rfc822": "eml",
};
const TYPE_OF: Record<string, string> = Object.fromEntries(Object.entries(EXT).map(([t, e]) => [e, t]));

/** documents/<user>/2026-11-30/<uuid>, or the older documents/2026-11-30/<uuid> and (emails) documents/2026-11-30/<uuid>.eml */
export const FILE_KEY = /^documents\/([0-9a-f-]{36}\/)?\d{4}-\d{2}-\d{2}\/[0-9a-f-]{36}(\.eml)?$/;
/** One file inside a document folder (or an older email file). */
export const FILE_PATH = /^documents\/([0-9a-f-]{36}\/)?\d{4}-\d{2}-\d{2}\/[0-9a-f-]{36}(\.eml|\/[\w.-]{1,80})$/;

const safeName = (s: string) => s.replace(/[^\w.-]+/g, "_").replace(/^\.+/, "").slice(0, 80) || "file";

/** Whose document this key or path is, or null for an older one that doesn't say. */
export const fileOwner = (key: string): string | null => /^documents\/([0-9a-f-]{36})\/\d{4}-/.exec(key)?.[1] ?? null;
/** The document a file belongs to: its path without the file name (an older email is its own document). */
export const fileKeyOf = (path: string): string => (path.endsWith(".eml") && FILE_KEY.test(path) ? path : path.slice(0, path.lastIndexOf("/")));

export const newFileKey = (userId: string, now = new Date()) => `documents/${userId}/${now.toISOString().slice(0, 10)}/${crypto.randomUUID()}`;

/** Saves the files of one document; returns its file key, or undefined when there was nothing to save. */
export async function saveFiles(bucket: FileBucket, files: StoredFile[], key: string): Promise<string | undefined> {
  if (!files.length) return undefined;
  const used = new Set<string>();
  let n = 0;
  for (const f of files) {
    const ext = EXT[f.type] ?? "bin";
    let name = f.name ? safeName(f.name) : `${++n}.${ext}`;
    if (!/\.\w+$/.test(name)) name += `.${ext}`;
    while (used.has(name)) name = name.replace(/(\.\w+)$/, `-${used.size}$1`);
    used.add(name);
    await bucket.put(`${key}/${name}`, f.data, { httpMetadata: { contentType: f.type } });
  }
  return key;
}

/** Saves files, but never lets a storage problem stop the receipt itself. */
export async function trySaveFiles(bucket: FileBucket | undefined, files: StoredFile[], userId: string): Promise<string | undefined> {
  if (!bucket || !files.length) return undefined;
  try {
    return await saveFiles(bucket, files, newFileKey(userId));
  } catch (e) {
    console.error("receipt files not saved", e);
    return undefined;
  }
}

const typeOf = (key: string, stored?: string) => stored || TYPE_OF[key.split(".").pop()?.toLowerCase() ?? ""] || "application/octet-stream";

/** The files of one document, in the order they were saved. */
export async function listFiles(bucket: FileBucket, fileKey: string): Promise<FileInfo[]> {
  if (!FILE_KEY.test(fileKey)) return [];
  if (fileKey.endsWith(".eml")) {
    const h = await bucket.head(fileKey);
    return h ? [{ key: fileKey, name: "email.eml", type: "message/rfc822", size: h.size }] : [];
  }
  const out: FileInfo[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: `${fileKey}/`, cursor, include: ["httpMetadata"] });
    for (const o of page.objects) out.push({ key: o.key, name: o.key.slice(fileKey.length + 1), type: typeOf(o.key, o.httpMetadata?.contentType), size: o.size });
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  // Photos first in their order (1.jpg, 2.jpg…), then documents, the email last.
  const rank = (f: FileInfo) => (f.type.startsWith("image/") ? 0 : f.type === "application/pdf" ? 1 : 2);
  return out.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, undefined, { numeric: true }));
}
