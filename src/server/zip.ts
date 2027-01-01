/**
 * A zip without compression, written file by file: photos are packed already, and anyone can open it without tally.
 * `unzip` reads only what `zipped` wrote.
 */
const TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export interface ZipFile {
  name: string;
  data: Uint8Array;
}

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
/** Sizes and places are 32 bits in a zip, and the number of files 16. */
const MAX_BYTES = 0xffffffff;
const MAX_FILES = 0xffff;

/** Little-endian fields of 2 or 4 bytes: [size, value]. */
function bytes(...fields: [2 | 4, number][]): Uint8Array<ArrayBuffer> {
  const out = new DataView(new ArrayBuffer(fields.reduce((n, [size]) => n + size, 0)));
  let at = 0;
  for (const [size, value] of fields) {
    if (size === 2) out.setUint16(at, value, true);
    else out.setUint32(at, value, true);
    at += size;
  }
  return new Uint8Array(out.buffer);
}

/** The pieces of the zip, one after the other. Only one file is in memory at a time. */
export async function* zipped(files: AsyncIterable<ZipFile>, at: Date): AsyncGenerator<Uint8Array> {
  const time = (at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | (at.getUTCSeconds() >> 1);
  const date = ((at.getUTCFullYear() - 1980) << 9) | ((at.getUTCMonth() + 1) << 5) | at.getUTCDate();
  const index: Uint8Array[] = [];
  let place = 0;
  let count = 0;
  for await (const { name, data } of files) {
    const path = new TextEncoder().encode(name);
    // Version 2.0, names in UTF-8, stored as it is.
    const about: [2 | 4, number][] = [[2, 20], [2, 0x800], [2, 0], [2, time], [2, date], [4, crc32(data)], [4, data.length], [4, data.length], [2, path.length], [2, 0]];
    if (place + data.length > MAX_BYTES || ++count > MAX_FILES) throw new Error("This is too much for one zip file.");
    index.push(bytes([4, CENTRAL], [2, 20], ...about, [2, 0], [2, 0], [2, 0], [4, 0], [4, place]), path);
    const head = bytes([4, LOCAL], ...about);
    yield head;
    yield path;
    yield data;
    place += head.length + path.length + data.length;
  }
  const size = index.reduce((n, part) => n + part.length, 0);
  yield* index;
  yield bytes([4, END], [2, 0], [2, 0], [2, count], [2, count], [4, size], [4, place], [2, 0]);
}

/** The files in a zip that `zipped` wrote. Throws when it is cut off or damaged. */
export function unzip(zip: Uint8Array): ZipFile[] {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const end = zip.length - 22;
  if (end < 0 || view.getUint32(end, true) !== END) throw new Error("This isn't a copy made by tally, or it is cut off.");
  const out: ZipFile[] = [];
  let at = 0;
  for (let left = view.getUint16(end + 10, true); left > 0; left--) {
    if (view.getUint32(at, true) !== LOCAL || view.getUint16(at + 8, true) !== 0) throw new Error("This zip was packed again by something else. Use the one tally gave you.");
    const [crc, size, name] = [view.getUint32(at + 14, true), view.getUint32(at + 18, true), view.getUint16(at + 26, true)];
    const from = at + 30 + name;
    const data = zip.slice(from, from + size);
    const path = new TextDecoder().decode(zip.subarray(at + 30, from));
    if (crc32(data) !== crc) throw new Error(`${path} in this copy is damaged.`);
    out.push({ name: path, data });
    at = from + size;
  }
  return out;
}
