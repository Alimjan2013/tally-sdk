/**
 * @is-ali/tally-sdk: what a UI (or any client of the API) needs. Safe in the browser: the values
 * come only from modules without database, AI or server imports (test/architecture.test.ts checks
 * this); everything else here is a type. Bank files: "@is-ali/tally-sdk/sources". A store that keeps data:
 * "@is-ali/tally-sdk/sqlite". The server around it: "@is-ali/tally-sdk/server", on "./cloudflare" or "./node".
 */
export { accountOf, isJoint, rowBalanceNames, type AccountDef } from "./core/accounts";
export { brandDomain } from "./core/brands";
export {
  costParts, groupBalances, ownerRows, settlePlan,
  type GroupCost, type GroupPayment, type GroupSplit, type MemberBalance, type Transfer,
} from "./core/group-split";
export { ruleFor, validateRule, type MerchantRule, type RuleOffer } from "./core/merchant-rules";
export { daysInMonth, forecastMonth, usualMonths, type MonthlyReport } from "./core/monthly-report";
export {
  bankText, categoryParts, isExchange, isExpense, isPayback, isSaving, isTransfer, merchantKey, myAmount, paidToPerson, sameMerchantKey,
  type CategoryPart, type CategoryTags, type MonthReport, type Report, type Txn,
} from "./core/report";
export { personCode } from "./core/mask";
export { namedOn } from "./core/names";
export { rowNameFor } from "./core/row-name";
export { createTally, type Tally, type TallyOptions, type Telling } from "./core/tally";
export type { ImportRow } from "./core/steps/import";
export type { Rule } from "./core/rule-engine";
export { memoryStore, type Change, type NewFact, type NewJudgment, type NewThing, type Store } from "./core/store";
export { PERSON, type Kind, type LedgerRow, type RawRow } from "./core/types";
export { roundParts } from "./core/util";

// The core model.
export type { Core, Fact, Judgment, Maker, SubjectType, Thing } from "./core/project";

// Shapes the API returns.
export type { Alert, MissingBill } from "./core/alerts";
export type { Jump, JumpDetail, JumpRow, Total } from "./core/jumps";
export type { BalanceSummary } from "./core/balances";
export type { Loan, LoanProgress } from "./core/loans";
export type { Balance, Debt, RowSplit, SplitInput } from "./core/debts";
export type { JointQuestion, TopUpCard, Whose } from "./core/joint";
export type { BillQuestion, StartPreview } from "./core/start-account";
export type { PersonEntry, PersonMoney, PlaceAnswer, PlaceQuestion, PlacesView } from "./core/ops/places";
export type { Returned, ReturnQuestion } from "./core/places/returned";
export type { AutoDecision, Recurring, Suggestion } from "./core/ops/decisions";
export type { HistoryChange, HistoryQuery, HistoryRow } from "./core/ops/history";
export type { AiAccess, AiApp, AiChange } from "./sqlite/ai-apps";
export type { Answered, Effect } from "./core/together";
export type { ScoredRow } from "./core/engine/receipt-match";
export type { SavedReceipt } from "./core/receipts";
export type { RuleItem, RuleList } from "./core/know";
export { patternWords } from "./core/know";
export type { Person, Relation } from "./core/people";
export type { JointSplit } from "./core/places/joint-split";
export type { Subscription, SubscriptionSummary, UpcomingCharge } from "./core/subscriptions";
export type { Trip, TripSummary } from "./core/trips";
