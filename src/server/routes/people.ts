import { Hono } from "hono";
import type { LedgerStore } from "../../sqlite/ledger";
import { validatePerson } from "../../core/people";
import { validateTrip } from "../../core/trips";
import type { PlaceAnswer } from "../../core/ops/places";
import { RETURNS, type Returned } from "../../core/places/returned";
import type { SplitInput } from "../../core/debts";
import { fail, UUID_RE, type AppType, st } from "../context";
import { route } from "../route";
import { view } from "../reads";

export const peopleRoutes = new Hono<AppType>();

const uuid = (x: unknown): x is string => typeof x === "string" && UUID_RE.test(x);
const okWeight = (w: unknown) => typeof w === "number" && Number.isFinite(w) && w > 0 && w <= 100;

/** {people: [{personId, weight}], myWeight} from a request body, or an error. */
function splitInput(body: any): SplitInput | string {
  const people = body?.people;
  const myWeight = body?.myWeight ?? 1;
  if (!Array.isArray(people) || people.length > 30 || !people.every((m: any) => typeof m?.personId === "string" && UUID_RE.test(m.personId) && okWeight(m.weight ?? 1)) || !(okWeight(myWeight) || myWeight === 0)) // 0: they owe all of it
    return "send {people: [{personId, weight}], myWeight}";
  if (new Set(people.map((m: any) => m.personId)).size !== people.length) return "a person is listed twice";
  return { people: people.map((m: any) => ({ personId: m.personId, weight: m.weight ?? 1 })), myWeight };
}

const settleAfter = (store: LedgerStore) => store.step("settle").catch((e: Error) => ({ error: e.message }));

/**
 * GET /api/people -> {
 *   people,     every person (you, partner, friends, family, and who the bank names) with the bank names that mean them
 *   balances,   what each person owes you (> 0) or you owe them (< 0), with every entry behind it
 *   trips,      every trip (a tag) with total, your part by category, who you split it with, and rows from its dates not tagged yet
 *   joint       who put what into the joint account, and what it spent, by month (last 12 months)
 * }
 */
peopleRoutes.get("/people", async (c) => c.json(await view(st(c), "people")));

/** POST /api/people {name, relation?, aliases?, notes?} */
route(peopleRoutes, "post", "/people", {
  body: (raw) => validatePerson(raw, true),
}, async (c, input) => ({ person: await st(c).people.create(input) }));

/** PATCH /api/people/:id  any of {name, relation, aliases, notes, archived} */
route(peopleRoutes, "patch", "/people/:id", { body: (raw) => validatePerson(raw, false) }, async (c, input, id) => {
  const store = st(c);
  const person = await store.people.update(id, input);
  return { person, settle: input.aliases ? await settleAfter(store) : null };
});

/** POST /api/people/:id/merge {into} -> they are the same person as `into`. */
route(peopleRoutes, "post", "/people/:id/merge", { body: (raw: any) => (uuid(raw?.into) ? { into: raw.into as string } : "into is required") }, (c, { into }, id) => st(c).people.merge(id, into));

/** DELETE /api/people/:id/merge -> a person of their own again. */
route(peopleRoutes, "delete", "/people/:id/merge", {}, async (c, _in, id) => {
  await st(c).people.split(id);
  return { ok: true };
});

/** PUT /api/transactions/:id/split {people: [{personId, weight}], myWeight} -> split a cost you paid. Empty people = all yours again. */
route(peopleRoutes, "put", "/transactions/:id/split", { body: splitInput }, async (c, input, id) => {
  const store = st(c);
  return { ...(await store.debts.split(id, input)), settle: input.people.length ? await settleAfter(store) : null };
});

// ---------- trips (tags) ----------

/** POST /api/trips {name, start?, end?, notes?} -> a new trip tag. */
route(peopleRoutes, "post", "/trips", {
  body: (raw) => validateTrip(raw, true),
}, async (c, input) => ({ trip: await st(c).trips.create(input) }));

/** PATCH /api/trips/:id any of {name, start, end, notes} */
route(peopleRoutes, "patch", "/trips/:id", { body: (raw) => validateTrip(raw, false) }, async (c, input, id) => ({ trip: await st(c).trips.update(id, input) }));

/** DELETE /api/trips/:id -> the trip goes; its rows only lose the tag. */
route(peopleRoutes, "delete", "/trips/:id", {}, (c, _in, id) => st(c).trips.delete(id));

/** PUT /api/trips/:id/rows {ids} -> tag these rows with the trip. PUT /api/trips/none/rows {ids} takes the tag off. Returns the old tags. */
route(peopleRoutes, "put", "/trips/:id/rows", {
  body: (raw) => (Array.isArray(raw?.ids) && raw.ids.length && raw.ids.length <= 500 && raw.ids.every((x: unknown) => typeof x === "string" && UUID_RE.test(x)) ? (raw.ids as string[]) : "send {ids: [...]}"),
  ids: [],
}, (c, ids, id) => {
  if (id !== "none" && !UUID_RE.test(id)) throw new Error("bad id");
  return st(c).trips.tag(id === "none" ? null : id, ids);
});

/** GET /api/trips -> every trip, newest first (for pickers and the trip filter). */
peopleRoutes.get("/trips", async (c) => c.json(await view(st(c), "trips")));

/** PUT /api/trips/:id/split {people, myWeight} -> split every cost tagged with the trip the same way. */
route(peopleRoutes, "put", "/trips/:id/split", { body: splitInput }, async (c, input, id) => {
  const store = st(c);
  return { ...(await store.trips.split(id, input)), settle: input.people.length ? await settleAfter(store) : null };
});

/**
 * POST /api/debts {personId, txnId} -> this row is money between you and them (a repayment, a loan).
 * POST /api/debts {personId, amount, note} -> write down something owed with no bank row.
 */
peopleRoutes.post("/debts", async (c) => {
  const body: any = await c.req.json().catch(() => ({}));
  if (typeof body.personId !== "string" || !UUID_RE.test(body.personId)) return c.json({ error: "personId is required" }, 400);
  try {
    const store = st(c);
    if (typeof body.txnId === "string") {
      if (!UUID_RE.test(body.txnId)) return c.json({ error: "bad txnId" }, 400);
      return c.json(await store.debts.assign(body.txnId, body.personId));
    }
    if (typeof body.amount !== "number" || !Number.isFinite(body.amount) || !body.amount || Math.abs(body.amount) > 1e6) return c.json({ error: "send txnId, or an amount" }, 400);
    if (typeof body.note !== "string" || !body.note.trim() || body.note.length > 300) return c.json({ error: "say what it was for (note)" }, 400);
    return c.json(await store.debts.add(body.personId, body.amount, body.note.trim()));
  } catch (e) {
    return fail(c, e);
  }
});

/**
 * POST /api/people/:id/write-off {amount?, category?} -> they won't pay (part of) it back (a deposit came back short).
 * That much (default: all they owe) becomes your cost on the rows you paid it from; `category` is needed when it was money you lent.
 */
route(peopleRoutes, "post", "/people/:id/write-off", {
  body: (raw: any) => {
    const amount = raw?.amount;
    if (amount != null && (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0 || amount > 1e6)) return "amount must be a number above 0";
    const category = raw?.category;
    if (category != null && (typeof category !== "string" || category.length > 100)) return "category must be a name";
    return { amount: amount ?? undefined, category: category ?? null };
  },
}, (c, input, id) => st(c).debts.writeOff(id, input));

/** DELETE /api/debts/:id -> take an entry back (a split comes off the row; a repayment's row goes back as it was). */
route(peopleRoutes, "delete", "/debts/:id", {}, (c, _in, id) => st(c).debts.remove(id));

// ---------- money that is with other people ----------

/** GET /api/places -> {total, people, questions, returned, same}: who has money of yours, and what to ask about it. */
route(peopleRoutes, "get", "/places", {}, (c) => st(c).places.list());

function placeAnswer(raw: any): { ids: string[]; answer: PlaceAnswer } | string {
  const { ids, as, category, personId } = raw ?? {};
  if (!Array.isArray(ids) || !ids.length || ids.length > 500 || !ids.every(uuid)) return "send {ids: [...], as}";
  if (as === "owed" || as === "mine" || as === "later" || as === "unsaid") return { ids, answer: { as } };
  if (as === "with") return uuid(personId) ? { ids, answer: { as, personId } } : "personId is required";
  if (as !== "spent" && as !== "earned") return "as must be spent, earned, owed, mine, with, later or unsaid";
  return typeof category === "string" && category && category.length <= 100 ? { ids, answer: { as, category } } : "category must be a name";
}

/** POST /api/places {ids, as, category?, personId?} -> what these payments with a person were; `batch` undoes it. */
route(peopleRoutes, "post", "/places", { body: placeAnswer }, (c, { ids, answer }) => st(c).places.answer(ids, answer));

/** POST /api/places/returned/:id {was: "mistake" | "loan" | "payback"} -> why money came back; `batch` undoes it, as an answer. */
route(peopleRoutes, "post", "/places/returned/:id", { body: (raw: any) => (RETURNS.includes(raw?.was) ? { was: raw.was as Returned } : "was must be mistake, loan or payback") }, (c, { was }, id) => st(c).places.returned(id, was));

/** POST /api/people/:id/even {category?} -> the little left between you counts as spent or earned, and is closed; `batch` undoes it, as an answer. */
route(peopleRoutes, "post", "/people/:id/even", {
  body: (raw: any) => (raw?.category == null || (typeof raw.category === "string" && raw.category.length <= 100) ? { category: raw?.category ?? null } : "category must be a name"),
}, (c, input, id) => st(c).places.even(id, input));

/** DELETE /api/places/:id -> takes an answer back (`id` is its batch). */
route(peopleRoutes, "delete", "/places/:id", {}, async (c, _in, id) => {
  await st(c).places.undo(id);
  return { ok: true };
});
