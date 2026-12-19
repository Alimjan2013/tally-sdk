/** Shapes of an Ask tally answer, shared by the worker and the app (no imports beyond types). */
import type { Kind } from "../../core/types";

export type Measure = "spending" | "income" | "saved" | "money_out" | "money_in";
export type By = "none" | "category" | "month" | "day" | "merchant" | "account" | "group" | "kind";

export interface Filters {
  from?: string;
  to?: string;
  text?: string;
  category?: string;
  kind?: string;
  account?: string;
  group?: string;
  min?: number;
  max?: number;
}

/** A row as the answer shows it: `mine` is its effect on your money in the answer (negative = it cost you), after share and paybacks. */
export interface AskRow {
  id: string;
  date: string;
  name: string;
  account: string | null;
  amountHome: number | null;
  mine: number;
  kind: Kind | null;
  /** Move only: where the money went. */
  to?: string;
  category: string | null;
  group: string | null;
}

export interface ChartData {
  title: string;
  by: By;
  measure: Measure;
  points: { label: string; value: number }[];
}

export interface Change {
  id: string;
  name: string;
  date: string;
  amountHome: number | null;
  patch: Patch;
  before: Patch;
}
export interface Patch {
  kind?: Kind | null;
  category?: string | null;
  group?: string | null;
  /** Trip tag (a group of type Trip as Ask sees it). */
  trip?: string | null;
  share?: number;
  needsReview?: boolean;
}
export interface Proposal {
  summary: string;
  /** A group that doesn't exist yet: the app creates it first, then sets `group` on every change. */
  newGroup: string | null;
  changes: Change[];
}

export interface AskAnswer {
  text: string;
  total: number | null;
  measure: Measure | null;
  chart: ChartData | null;
  rows: AskRow[];
  /** Rows behind the answer beyond the ones sent. */
  moreRows: number;
  proposal: Proposal | null;
  /** The tools used, for "how tally got this". */
  steps: string[];
}

export interface AskTurn {
  q: string;
  a: string;
}
