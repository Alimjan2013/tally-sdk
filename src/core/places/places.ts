/**
 * Money is in one of three places: with you, outside (spent or earned), or with someone else. Every bank line moves
 * money between two of them, so a line is split into parts that say where its money went, and the parts always add
 * up to the line. What a transfer to someone is for isn't known from who they are: it stays with them, as their
 * balance, until it comes back or something says what it was.
 */
export type Place =
  /** Still yours: your other account, savings, a card paid off, a currency exchanged. */
  | { in: "mine" }
  /** Spent, or earned when `income`. The category is a label on it. */
  | { in: "outside"; category: string | null; income?: boolean }
  /** With a person, a landlord, an employer. */
  | { in: "with"; who: string };

export interface Part {
  /** Whole cents of the home currency, with the line's sign: below 0 left your account. */
  cents: number;
  place: Place;
  /** What says so. A part with someone else that nothing explains yet has none. */
  why?: "came-back" | "split" | "said" | "unseen" | "even";
}

/** A line as the model needs it. `cents` is your part of the line: half of it on a joint account. */
export interface Line {
  id: string;
  date: string;
  cents: number;
  /** In whole cents of the currency it was paid in: what decides whether money came back, whatever the rate did since. */
  paid: { cents: number; currency: string };
  parts: Part[];
  /** Who was at the other end, when that was a person: also when what you gave them counts as spent. */
  who?: string;
  /** Paying off a card: what of it goes beyond the purchases tally knows (in cents of `cents`), while you haven't said what that was. */
  unseen?: { cents: number; lender: string };
  /** It went somewhere and came back (returned.ts). "asked": why is still a question. */
  returned?: "asked" | "settled";
  /** You said where its money is. */
  answered?: true;
}

export const partsTotal = (parts: { cents: number }[]) => parts.reduce((s, p) => s + p.cents, 0);
