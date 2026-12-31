/** Files in a folder: each key is a path in it (see ./names.ts), and `.types` beside them keeps their content types. */
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { FileInfo, Files } from "../server/platform";
import { fileName, nameOf } from "./names";

const gone = (e: unknown): null => {
  if (["ENOENT", "ENOTDIR", "EISDIR", "ERR_FS_EISDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) return null;
  throw e;
};

export function folderFiles(folder: string): Files {
  const pathOf = (key: string) => key.split("/").map(fileName).join("/");
  const typePath = (path: string) => join(folder, ".types", path);

  /** Written beside it first, so a crash halfway leaves the old file and never half of the new one. */
  async function write(path: string, data: ArrayBuffer | string) {
    const draft = join(folder, ".new", crypto.randomUUID());
    await Promise.all([mkdir(dirname(draft), { recursive: true }), mkdir(dirname(path), { recursive: true })]);
    try {
      await writeFile(draft, typeof data === "string" ? data : new Uint8Array(data));
      await rename(draft, path);
    } finally {
      await rm(draft, { force: true });
    }
  }

  async function info(path: string, key: string): Promise<FileInfo | null> {
    const [s, type] = await Promise.all([stat(join(folder, path)).catch(gone), readFile(typePath(path), "utf8").catch(gone)]);
    return s?.isFile() ? { key, size: s.size, ...(type && { type }), saved: s.mtime } : null;
  }

  return {
    async put(key, data, type) {
      const path = pathOf(key);
      await write(typePath(path), type);
      await write(join(folder, path), data);
    },
    async get(key) {
      const path = pathOf(key);
      const about = await info(path, key);
      const body = about && (await readFile(join(folder, path)).catch(gone));
      // A copy: a small file's bytes share their buffer with others.
      return body ? { ...about, size: body.length, body: new Uint8Array(body).buffer } : null;
    },
    async list(prefix) {
      // The folder the prefix is certain about; what is left of it is compared by key.
      const sure = prefix.split("/").slice(0, -1).map(fileName).join("/");
      const found = (await readdir(join(folder, sure), { recursive: true, withFileTypes: true }).catch(gone)) ?? [];
      const all = await Promise.all(
        found.map(async (f) => {
          const path = join(f.parentPath, f.name).slice(join(folder, "/").length).replaceAll("\\", "/");
          const parts = path.split("/").map(nameOf);
          const key = parts.join("/");
          return f.isFile() && !parts.includes(null) && key.startsWith(prefix) ? info(path, key) : null;
        }),
      );
      return all.filter((f) => f !== null).sort((a, b) => (a.key < b.key ? -1 : 1));
    },
    async delete(key) {
      const path = pathOf(key);
      await rm(join(folder, path), { force: true }).catch(gone);
      await rm(typePath(path), { force: true }).catch(gone);
    },
  };
}
