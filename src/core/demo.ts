/**
 * Made-up ledger for trying the UI without a database (/?demo=1 or no DATABASE_URL).
 * Names and amounts are invented; the shape follows what the importers write.
 */
import { acc, shareOf, type AccountDef } from "./accounts";
import type { BalanceKey, Snapshot } from "./balances";
import type { Group } from "./groups";
import type { Trip } from "./trips";
import type { Txn } from "./report";
import type { Account, Kind } from "./types";

/** The demo household's accounts (made up): what the demo user told tally about their accounts. */
export const DEMO_ACCOUNTS: AccountDef[] = [
  acc({ name: "S-Pankki", ledger: true, balance: true, source: "manual", cash: true, ledgerTarget: true, balanceTarget: true, note: "Salary account", hint: "Salary account. No balance in the screenshots, so calibrate it by hand." }),
  acc({ name: "Revolut", feeApart: true, ledger: true, balance: true, source: "statement", cash: true, ledgerTarget: true, balanceTarget: true, note: "Main, for spending", hint: "Main: the EUR spending balance, without Flexible Cash Funds. Updated from the bank (or the statement's Balance column)." }),
  acc({ name: "Revolut Savings", kind: "savings", balance: true, source: "deposits", cash: true, note: "Flexible Cash Funds", hint: "Flexible Cash Funds. Moves to and from Main are added; calibrate now and then to catch the interest." }),
  acc({ name: "Revolut Invest", kind: "invested", balance: true, source: "deposits", note: "Funds and robo-advisor", hint: "Brokerage account + robo-advisor. Moves in and out of Revolut are added; calibrate now and then to catch market gains or losses." }),
  acc({ name: "Revolut Joint", feeApart: true, share: 0.5, joint: true, ledger: true, balance: true, source: "statement", cash: true, ledgerTarget: true, balanceTarget: true, note: "With your partner, 50% yours", hint: "Shared with your partner: half counts to you." }),
  acc({ name: "Wise", ledger: true, balance: true, source: "statement", cash: true, ledgerTarget: true, balanceTarget: true, note: "EUR balance, for changing money", hint: "Only used to change money, so it should stay near zero. Updated from the EUR statement's Running Balance." }),
  acc({ name: "Danske", kind: "savings", balance: true, source: "deposits", balanceTarget: true, note: "Savings, both accounts summed", hint: "Two savings accounts at the same bank, summed. Transfers you send there are added. Calibrate now and then." }),
  acc({ name: "Nordnet", kind: "invested", ledger: true, balance: true, source: "deposits", balanceTarget: true, note: "Investments", hint: "Deposits (Trustly) are added. Calibrate now and then to catch market gains or losses." }),
  acc({ name: "Danske Savings", kind: "savings", ledger: true, ledgerTarget: true, balanceAs: "Danske" }),
];


type Seed = [day: number, name: string, account: Account, amount: number, kind: Kind, category: string | null, review?: boolean, notes?: string, to?: string];

const MONTH: Seed[] = [
  [1, "Salary Example Employer Oy", "S-Pankki", 2790, "Earn", "Salary"],
  [2, "To joint account", "S-Pankki", -800, "Move", "Internal Transfer"],
  [2, "Contribution to joint account", "Revolut Joint", 800, "Move", "Internal Transfer"],
  [3, "Avara Rent", "Revolut Joint", -1405, "Spend", "Housing & Rent"],
  [4, "Trustly Group AB", "S-Pankki", -400, "Move", "Internal Transfer"],
  [4, "Apple Pay deposit", "Revolut", 400, "Move", "Internal Transfer"],
  [5, "Prisma", "Revolut Joint", -86.4, "Spend", "Groceries & Food"],
  [6, "Spotify", "Revolut", -11.99, "Spend", "Subscriptions & Tech"],
  [7, "Fitness Gym", "Wise", -39.9, "Spend", "Health"],
  [8, "K-Market", "Revolut", -23.15, "Spend", "Groceries & Food"],
  [9, "Helen", "Revolut Joint", -48.2, "Spend", "Phone & Utilities"],
  [10, "To EUR Flexible Cash Funds", "Revolut", -150, "Move", null, false, "", "Revolut Savings"],
  [11, "Converted EUR to CNY", "Wise", -500, "Move", null, false, "", "Wise"],
  [11, "Sent to family abroad", "Wise", -497.5, "Spend", "Sent home"],
  [12, "HSL", "Revolut", -63.9, "Spend", "Transport & Travel"],
  [14, "Lidl", "Revolut Joint", -54.3, "Spend", "Groceries & Food"],
  [15, "Espresso House", "Revolut", -6.8, "Spend", "Dining & Cafes"],
  [16, "DNA", "Revolut", -24.9, "Spend", "Phone & Utilities"],
  [18, "Claude.ai subscription", "Revolut", -21.5, "Spend", "Subscriptions & Tech"],
  [20, "Alepa", "Revolut", -17.4, "Spend", "Groceries & Food"],
  [22, "Wolt", "Revolut", -28.9, "Spend", "Dining & Cafes"],
  [24, "To Danske savings", "S-Pankki", -300, "Move", null, false, "To Danske Savings (no matching transfer found)", "Danske Savings"],
  [26, "Prisma", "Revolut Joint", -112.6, "Spend", "Groceries & Food"],
];

const EXTRA: Record<string, Seed[]> = {
  "2026-08": [
    [19, "Ikea", "Revolut Joint", -219, "Spend", "Shopping & Miscellaneous"],
    [27, "Mystery Shop Oy", "Revolut", -12, "Spend", null, true],
  ],
  "2026-09": [
    [13, "Finnkino", "Revolut", -14.5, "Spend", "Shopping & Miscellaneous"],
    [21, "Payment from a friend", "Revolut", 120, "Spend", null, true, "Money from someone else: repayment or group trip?"],
  ],
  "2026-10": [
    [3, "Salary bonus Example Employer Oy", "S-Pankki", 462, "Earn", "Salary"],
    [17, "Booking.com hotel", "Revolut", -380, "Spend", "Accommodation"],
    [17, "Finnair", "Revolut", -245, "Spend", "Transport & Travel"],
    [25, "From a friend", "Revolut", 210, "Spend", "Reimbursement / Roommate"],
  ],
  "2026-11": [
    [13, "Unknown transfer", "Revolut", -60, "Move", "Internal Transfer", true],
    [23, "To partner", "Revolut", -45, "Spend", null, true, "Paid to partner: shared cost or gift?"],
  ],
};

export function demoTxns(): Txn[] {
  const out: Txn[] = [];
  for (const month of ["2026-08", "2026-09", "2026-10", "2026-11"]) {
    const wobble = Number(month.slice(5)) % 3; // small month-to-month differences
    for (const [i, [day, name, account, amount, kind, category, review, notes, to]] of [...MONTH, ...(EXTRA[month] ?? [])].entries()) {
      const variable = category === "Groceries & Food" || category === "Dining & Cafes";
      const amt = variable ? Math.round(amount * (0.85 + wobble * 0.12) * 100) / 100 : amount;
      out.push({
        id: `demo-${month}-${i}`,
        date: `${month}-${String(day).padStart(2, "0")}`,
        name,
        account,
        amountEur: amt,
        kind,
        category,
        to: to ?? null,
        share: shareOf(account, DEMO_ACCOUNTS),
        needsReview: review ?? false,
        notes: notes ?? "",
        matched: kind === "Move" && !to && !review,
        group: null,
        trip: month === "2026-10" && DEMO_TRIP_ROWS.includes(name) ? DEMO_TRIP_ID : null,
        ...(name === "K-Market" ? { receiptItems: 8 } : {}),
      });
    }
  }
  return out.sort((a, b) => b.date.localeCompare(a.date));
}

const DEMO_TRIP_ID = "demo-trip";
const DEMO_TRIP_ROWS = ["Booking.com hotel", "Finnair", "From a friend"];

/** Related rows in the demo: none yet (trips are tags, see demoTrips). */
export function demoGroups(): Group[] {
  return [];
}

export function demoTrips(): Trip[] {
  return [{ id: DEMO_TRIP_ID, name: "Weekend trip with friends", start: "2026-10-17", end: "2026-10-19", notes: "Made-up example" }];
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
    s("S-Pankki", "2026-07-31", 1850),
    s("S-Pankki", "2026-10-31", 3420, "Manual", -12.4),
    s("Revolut", "2026-11-20", 632.35, "Statement", 0),
    s("Revolut Joint", "2026-11-20", 960.1, "Statement", 0),
    s("Revolut Savings", "2026-11-20", 2400),
    s("Revolut Invest", "2026-07-31", 1500),
    s("Wise", "2026-11-12", 2.5, "Statement", 0),
    s("Danske", "2026-07-31", 5200),
    s("Nordnet", "2026-09-30", 3100, "Manual", 84.2),
  ];
}

/** The demo household's categories for the Inbox's answers and transfer matching (category thing data `answer`). */
export const DEMO_ANSWERS = { gift: "Gifts", "gift-in": "Other Income", refund: "Refund / PayPal", payback: "Reimbursement / Roommate", move: "Internal Transfer", "other-spend": "Other Expense" } as const;
