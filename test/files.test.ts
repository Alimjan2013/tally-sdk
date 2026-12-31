import { describe, expect, it } from "vitest";
import { FILE_KEY, FILE_PATH, fileKeyOf, fileOwner, listFiles, newFileKey, saveFiles, trySaveFiles } from "../src/server/files";
import { validateSave } from "../src/core/receipts";

/** Enough of R2 for these tests. */
function memBucket() {
  const objs = new Map<string, { data: ArrayBuffer; type?: string }>();
  return {
    objs,
    put: async (key: string, data: ArrayBuffer, o?: { httpMetadata?: { contentType?: string } }) => void objs.set(key, { data, type: o?.httpMetadata?.contentType }),
    head: async (key: string) => (objs.has(key) ? { size: objs.get(key)!.data.byteLength } : null),
    list: async ({ prefix }: { prefix: string }) => ({
      truncated: false,
      objects: [...objs].filter(([k]) => k.startsWith(prefix)).map(([key, v]) => ({ key, size: v.data.byteLength, httpMetadata: { contentType: v.type } })),
    }),
  } as unknown as R2Bucket & { objs: Map<string, unknown> };
}
const me = "00000000-0000-4000-8000-0000000000aa";
const buf = (n: number) => new Uint8Array(n).buffer;

describe("receipt files", () => {
  it("saves a document's files in one folder and lists photos first, in order", async () => {
    const b = memBucket();
    const key = await saveFiles(b, [
      { data: buf(3), type: "message/rfc822", name: "mail.eml" },
      { data: buf(1), type: "image/jpeg" },
      { data: buf(2), type: "application/pdf", name: "Invoice 42.pdf" },
      { data: buf(1), type: "image/png" },
    ], newFileKey(me));
    expect(key).toMatch(FILE_KEY);
    const files = await listFiles(b, key!);
    expect(files.map((f) => [f.name, f.type])).toEqual([
      ["1.jpg", "image/jpeg"],
      ["2.png", "image/png"],
      ["Invoice_42.pdf", "application/pdf"],
      ["mail.eml", "message/rfc822"],
    ]);
    for (const f of files) {
      expect(f.key).toMatch(FILE_PATH);
      expect([fileOwner(f.key), fileKeyOf(f.key)]).toEqual([me, key]); // the key says whose it is
    }
  });

  it("still lists an email saved the old way, and refuses keys outside documents/", async () => {
    const b = memBucket();
    const old = "documents/2026-11-30/0b8a5b2e-55d9-4f43-9a3c-7d7f1f6f9e10.eml";
    await b.put(old, buf(5));
    expect(await listFiles(b, old)).toEqual([{ key: old, name: "email.eml", type: "message/rfc822", size: 5 }]);
    expect([fileOwner(old), fileKeyOf(old), fileKeyOf(old.replace(".eml", "/1.jpg"))]).toEqual([null, old, old.replace(".eml", "")]);
    expect(await listFiles(b, "neon/2026-11-01")).toEqual([]);
    expect(FILE_PATH.test("documents/2026-11-30/0b8a5b2e-55d9-4f43-9a3c-7d7f1f6f9e10/../../neon/x.csv")).toBe(false);
  });

  it("never stops a receipt when there is no bucket or it fails", async () => {
    expect(await trySaveFiles(undefined, [{ data: buf(1), type: "image/jpeg" }], me)).toBeUndefined();
    const broken = { put: async () => Promise.reject(new Error("R2 down")) } as unknown as R2Bucket;
    expect(await trySaveFiles(broken, [{ data: buf(1), type: "image/jpeg" }], me)).toBeUndefined();
  });

  it("takes the file key with saved items, only when it looks like one", () => {
    const base = { date: "2026-11-30", ledgerRow: null, items: [{ item: "Milk", price: 1.2 }] };
    const key = "documents/2026-11-30/0b8a5b2e-55d9-4f43-9a3c-7d7f1f6f9e10";
    expect((validateSave({ ...base, fileKey: key }) as any).fileKey).toBe(key);
    expect((validateSave({ ...base, fileKey: "neon/2026-11-01/x.csv" }) as any).fileKey).toBeUndefined();
  });
});
