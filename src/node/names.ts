/**
 * An id or a key as a file name, and back. Two different ones never share a file, also on a disk that takes "A" and "a"
 * for the same, and none can point outside its folder: all but a-z, 0-9, "_", "-" and a dot that isn't in front is escaped.
 */
export function fileName(text: string): string {
  const name = text.replace(/^\.|[^a-z0-9_.-]+/gu, (s) => [...new TextEncoder().encode(s)].map((b) => `~${b.toString(16).padStart(2, "0")}`).join(""));
  if (!name || name.length > 200) throw new Error(name ? "This id or key is too long for a file name." : "An id, and each part of a key, needs at least one character.");
  return name;
}

/** Null for a file that isn't from here, such as one a person put in the folder. */
export function nameOf(file: string): string | null {
  try {
    const text = decodeURIComponent(file.replaceAll("~", "%"));
    return fileName(text) === file ? text : null;
  } catch {
    return null;
  }
}
