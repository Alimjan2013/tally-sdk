/** Files in an R2 bucket. */
import type { FileInfo, Files } from "../server/platform";

const infoOf = (o: R2Object): FileInfo => ({ key: o.key, size: o.size, type: o.httpMetadata?.contentType, saved: o.uploaded });

export function r2Files(bucket: R2Bucket): Files {
  return {
    async put(key, data, type) {
      await bucket.put(key, data, { httpMetadata: { contentType: type } });
    },
    async get(key) {
      const o = await bucket.get(key);
      return o && { ...infoOf(o), body: o.body };
    },
    async list(prefix) {
      const out: FileInfo[] = [];
      let cursor: string | undefined;
      do {
        const page = await bucket.list({ prefix, cursor, include: ["httpMetadata"] });
        out.push(...page.objects.map(infoOf));
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
      return out;
    },
    delete: (key) => bucket.delete(key),
  };
}
