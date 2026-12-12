/** The sources tally ships with, a lookup by id and file detection. */
import type { Know } from "../core/rule-engine";
import type { Source } from "../spec/source";
import { STATEMENT_SOURCES } from "./statements";

export const SOURCES: Source[] = STATEMENT_SOURCES;
export const SOURCE_IDS = SOURCES.map((s) => s.id);

export const getSource = (id: string | undefined | null): Source | undefined => SOURCES.find((s) => s.id === id);

/** The first source that says the file is its own, or null. Order matters (see statements.ts). */
export function detectSource(fileName: string, text: string, know?: Pick<Know, "partner">, sources: Source[] = SOURCES): Source | null {
  return sources.find((s) => s.doDetect?.(fileName, text, know)) ?? null;
}
