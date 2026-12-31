import type { Files } from "../server/platform";
import { same, type Case } from "./check";

const text = async (body: ReadableStream | ArrayBuffer) => new Response(body).text();

/** For `Files`: `make` gives an empty place each time, or one whose keys start with a prefix nobody else uses. */
export function filesContract(make: () => Files | Promise<Files>): Case[] {
  const over = (name: string, run: (files: Files) => Promise<void>): Case => ({ name: `files: ${name}`, run: async () => run(await make()) });
  return [
    over("gives back what was saved, with its type and size; null for what isn't there", async (files) => {
      await files.put("a/1.txt", "Käsi", "text/plain");
      const got = await files.get("a/1.txt");
      same([got?.key, got?.size, got?.type, got && (await text(got.body)), got?.saved instanceof Date], ["a/1.txt", 5, "text/plain", "Käsi", true], "the file");
      await files.put("a/2.bin", new Uint8Array([1, 2, 3]).buffer as ArrayBuffer, "image/jpeg");
      same([...new Uint8Array(await new Response((await files.get("a/2.bin"))!.body).arrayBuffer())], [1, 2, 3], "bytes");
      same(await files.get("a/3.txt"), null, "a file that isn't there");
      same(await files.get("a"), null, "a folder is no file");
    }),
    over("saving again replaces it", async (files) => {
      await files.put("a/1.txt", "one", "text/plain");
      await files.put("a/1.txt", "two", "application/x-ndjson");
      const got = await files.get("a/1.txt");
      same([got?.type, got && (await text(got.body))], ["application/x-ndjson", "two"], "the new one");
    }),
    over("lists by the start of the key, in order, and nothing beside it", async (files) => {
      for (const key of ["b/2.txt", "b/1.txt", "b/c/3.txt", "bb/4.txt", "a.txt"]) await files.put(key, key, "text/plain");
      same((await files.list("b/")).map((f) => f.key), ["b/1.txt", "b/2.txt", "b/c/3.txt"], "b/");
      same((await files.list("none/")).map((f) => f.key), [], "nothing there");
      const [first] = await files.list("b/1");
      same([first?.size, first?.saved instanceof Date], [7, true], "what is known of a file");
    }),
    over("deletes, also what was never there", async (files) => {
      await files.put("a/1.txt", "x", "text/plain");
      await files.delete("a/1.txt");
      await files.delete("a/1.txt");
      same([await files.get("a/1.txt"), (await files.list("a/")).length], [null, 0], "gone");
    }),
  ];
}
