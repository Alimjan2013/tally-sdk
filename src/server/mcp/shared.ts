/** What the reading and the changing tools share. */
import { z } from "zod";

export const DAY = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");
/** The first `most`, and how many that leaves out: a cut list must never look whole. */
export const cut = <T>(list: T[], most: number) => ({ list: list.slice(0, most), left_out: Math.max(0, list.length - most) });
