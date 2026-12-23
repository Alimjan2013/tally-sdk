/**
 * Made-up ledger for trying the UI without a database (/?demo=1 or no DATABASE_URL).
 * Names and amounts are invented; the shape follows what the importers write.
 */
import { acc, shareOf, type AccountDef } from "./accounts";
import type { BalanceKey, Snapshot } from "./balances";
import type { Group } from "./groups";
import type { Txn } from "./report";
import type { Account, Kind } from "./types";

/** The demo household's accounts (made up): what the demo user told tally about their accounts. */
export const DEMO_ACCOUNTS: AccountDef[] = [
  acc({ name: "Everyday", feeApart: true, ledger: true, balance: true, source: "statement", cash: true, ledgerTarget: true, balanceTarget: true, note: "Salary and spending", hint: "Where the salary comes in and most things are paid from. Updated from the bank (or the statement's Balance column)." }),
  acc({ name: "Business", ledger: true, balance: true, source: "manual", cash: true, ledgerTarget: true, balanceTarget: true, note: "Pottery courses", hint: "What the pottery courses bring in and cost. Calibrate it by hand." }),
  acc({ name: "Our Home", feeApart: true, share: 0.5, joint: true, ledger: true, balance: true, source: "statement", cash: true, ledgerTarget: true, balanceTarget: true, note: "With your partner, 50% yours", hint: "Shared with your partner: half counts to you." }),
  acc({ name: "Travel Money", ledger: true, balance: true, source: "statement", cash: true, ledgerTarget: true, balanceTarget: true, note: "Several currencies", hint: "Kroner for the summer house, and other currencies on trips." }),
  acc({ name: "Rainy Day", kind: "savings", balance: true, source: "deposits", cash: true, balanceTarget: true, note: "Savings", hint: "Transfers you send there are added. Calibrate now and then to catch the interest." }),
  acc({ name: "Index Funds", kind: "invested", ledger: true, balance: true, source: "deposits", balanceTarget: true, note: "Investments", hint: "Deposits are added. Calibrate now and then to catch market gains or losses." }),
  acc({ name: "Fixed Term", kind: "savings", ledger: true, ledgerTarget: true, balanceAs: "Rainy Day" }),
];


type Seed = [day: number, name: string, account: Account, amount: number, kind: Kind, category: string | null, review?: boolean, notes?: string, to?: string];

const MONTH: Seed[] = [
  [2, "To joint account", "Everyday", -650, "Move", "Transfers"],
  [2, "Contribution to joint account", "Our Home", 650, "Move", "Transfers"],
  [3, "Mortgage", "Our Home", -890, "Spend", "Housing"],
  [4, "Card top-up", "Everyday", -120, "Move", "Transfers"],
  [4, "Card top-up", "Travel Money", 120, "Move", "Transfers"],
  [5, "Greengrocer", "Our Home", -74.6, "Spend", "Groceries"],
  [6, "Pottery course fees", "Business", 780, "Earn", "Business"],
  [7, "Clay and glazes", "Business", -135, "Spend", "Business Costs"],
  [8, "Corner Foods", "Everyday", -19.35, "Spend", "Groceries"],
  [9, "Power Company", "Our Home", -61.5, "Spend", "Utilities"],
  [10, "Netflix", "Everyday", -13.99, "Spend", "Subscriptions"],
  [11, "Converted EUR to DKK", "Travel Money", -90, "Move", null, false, "", "Travel Money"],
  [11, "Summer house power", "Travel Money", -85, "Spend", "Summer House"],
  [12, "Child care", "Our Home", -240, "Spend", "Children"],
  [13, "Car insurance", "Everyday", -47.8, "Spend", "Car"],
  [14, "Lidl", "Our Home", -58.2, "Spend", "Groceries"],
  [15, "Corner Cafe", "Everyday", -7.4, "Spend", "Restaurants"],
  [16, "Phone Co", "Everyday", -18.9, "Spend", "Utilities"],
  [18, "To savings vault", "Everyday", -200, "Move", null, false, "", "Rainy Day"],
  [20, "Petrol station", "Everyday", -52.3, "Spend", "Car"],
  [22, "Pizza Place", "Everyday", -31.5, "Spend", "Restaurants"],
  [25, "Salary Example Employer", "Everyday", 2480, "Earn", "Salary"],
  [26, "Broker deposit", "Business", -100, "Move", null, false, "To Index Funds (no matching transfer found)", "Index Funds"],
  [27, "Greengrocer", "Our Home", -96.4, "Spend", "Groceries"],
];

const EXTRA: Record<string, Seed[]> = {
  "2026-08": [
    [19, "Ikea", "Our Home", -164, "Spend", "Shopping"],
    [27, "Mystery Shop", "Everyday", -12, "Spend", null, true],
  ],
  "2026-09": [
    [13, "Cinema", "Everyday", -14.5, "Spend", "Fun"],
    [21, "Payment from a friend", "Everyday", 35, "Spend", null, true, "Money from someone else: repayment or group trip?"],
  ],
  "2026-10": [
    [3, "Pottery fair", "Business", 310, "Earn", "Business"],
    [17, "Lakeside hotel", "Everyday", -290, "Spend", "Lodging"],
    [17, "Train tickets", "Everyday", -118, "Spend", "Travel"],
    [25, "From a friend", "Everyday", 145, "Spend", "Paid Back"],
  ],
  "2026-11": [
    [13, "Unknown transfer", "Everyday", -60, "Move", "Transfers", true],
    [23, "To partner", "Everyday", -45, "Spend", null, true, "Paid to partner: shared cost or gift?"],
  ],
};

export function demoTxns(): Txn[] {
  const out: Txn[] = [];
  for (const month of ["2026-08", "2026-09", "2026-10", "2026-11"]) {
    const wobble = Number(month.slice(5)) % 3; // small month-to-month differences
    for (const [i, [day, name, account, amount, kind, category, review, notes, to]] of [...MONTH, ...(EXTRA[month] ?? [])].entries()) {
      const variable = category === "Groceries" || category === "Restaurants";
      const amt = variable ? Math.round(amount * (0.85 + wobble * 0.12) * 100) / 100 : amount;
      out.push({
        id: `demo-${month}-${i}`,
        date: `${month}-${String(day).padStart(2, "0")}`,
        name,
        account,
        amountHome: amt,
        kind,
        category,
        to: to ?? null,
        share: shareOf(account, DEMO_ACCOUNTS),
        needsReview: review ?? false,
        notes: notes ?? "",
        matched: kind === "Move" && !to && !review,
        group: null,
        trip: month === "2026-10" && DEMO_TRIP_ROWS.includes(name) ? DEMO_TRIP_ID : null,
        ...(name === "Corner Foods" ? { receiptItems: 8 } : {}),
      });
    }
  }
  return out.sort((a, b) => b.date.localeCompare(a.date));
}

const DEMO_TRIP_ID = "demo-trip";
const DEMO_TRIP_ROWS = ["Lakeside hotel", "Train tickets", "From a friend"];

/** Related rows in the demo: none yet (trips are tags). */
export function demoGroups(): Group[] {
  return [];
}

/** Made-up balance snapshots for the demo: one per account in early August, a few later calibrations. */
export function demoSnapshots(): Snapshot[] {
  const s = (account: BalanceKey, date: string, balance: number, source: Snapshot["source"] = "Manual", gap: number | null = null): Snapshot => ({
    id: `demo-snap-${account}-${date}`,
    account,
    date,
    balance,
    currency: "EUR",
    source,
    expected: gap === null ? null : balance - gap,
    gap,
    note: "",
    created: `${date}T12:00:00Z`,
  });
  return [
    s("Everyday", "2026-11-20", 1240.5, "Statement", 0),
    s("Business", "2026-07-31", 900),
    s("Business", "2026-10-31", 2870, "Manual", -15.5),
    s("Our Home", "2026-11-20", 480.2, "Statement", 0),
    s("Travel Money", "2026-11-12", 35.5, "Statement", 0),
    s("Rainy Day", "2026-07-31", 3600),
    s("Index Funds", "2026-09-30", 2250, "Manual", 40.5),
  ];
}

/** The demo household's categories for the Inbox's answers and transfer matching (category thing data `answer`). */
export const DEMO_ANSWERS = { gift: "Gifts", "gift-in": "Other Income", refund: "Refunds", payback: "Paid Back", move: "Transfers", "other-spend": "Other" } as const;
