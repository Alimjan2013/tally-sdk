import { Hono } from "hono";
import { dbStore, load } from "../../core/db/core";
import type { Db } from "../../core/db/client";
import { runStep } from "../../core/pipeline";
import { createPerson, listPeople, loadJoint, updatePerson, validatePerson } from "../../core/people";
import { createTrip, deleteTrip, listTrips, tagRows, updateTrip, validateTrip } from "../../core/trips";
import { balances } from "../../core/debts";
import { addManual, assignRow, listDebts, removeDebt, splitRow, splitTrip, type SplitInput } from "../../core/db/store-debts";
import { engineStore, fail, UUID_RE, type AppType } from "../context";
import { route } from "../route";

export const peopleRoutes = new Hono<AppType>();

const okWeight = (w: unknown) => typeof w === "number" && Number.isFinite(w) && w > 0 && w <= 100;

/** {people: [{personId, weight}], myWeight} from a request body, or an error. */
function splitInput(body: any): SplitInput | string {
  const people = body?.people;
  const myWeight = body?.myWeight ?? 1;
  if (!Array.isArray(people) || people.length > 30 || !people.every((m: any) => typeof m?.personId === "string" && UUID_RE.test(m.personId) && okWeight(m.weight ?? 1)) || !okWeight(myWeight))
    return "send {people: [{personId, weight}], myWeight}";
  if (new Set(people.map((m: any) => m.personId)).size !== people.length) return "a person is listed twice";
  return { people: people.map((m: any) => ({ personId: m.personId, weight: m.weight ?? 1 })), myWeight };
}

const settleAfter = (db: Db) => runStep(dbStore(db), "settle").catch((e: Error) => ({ error: e.message }));

/**
 * GET /api/people -> {
 *   people,     every person (you, partner, friends, family) with the bank names that mean them
 *   balances,   what each person owes you (> 0) or you owe them (< 0), with every entry behind it
 *   unassigned, rows moved with a person (to = "person") nobody has been named for yet
 *   trips,      every trip (a tag) with total, your part by category, who you split it with, and rows from its dates not tagged yet
 *   joint       who topped up the Revolut Joint account, by month (last 12 months)
 * }
 */
peopleRoutes.get("/people", async (c) => {
  const db = engineStore(c.env).db;
  const [people, debts] = await Promise.all([listPeople(db), listDebts(db)]);
  const [trips, joint, l] = await Promise.all([listTrips(db, debts, people), loadJoint(db), load(db)]);
  const named = new Set(debts.map((d) => d.txnId));
  const unassigned = l.rows
    .filter((t) => t.kind === "Move" && t.to === "person" && !named.has(t.id))
    .slice(0, 50)
    .map(({ id, date, name, amountEur }) => ({ id, date, name, amountEur }));
  return c.json({ people, balances: balances(people, debts), unassigned, trips, joint });
});

/** POST /api/people {name, relation?, aliases?, notes?} */
route(peopleRoutes, "post", "/people", {
  body: (raw) => validatePerson(raw, true),
}, async (c, input) => ({ person: await createPerson(engineStore(c.env).db, input) }));

/** PATCH /api/people/:id  any of {name, relation, aliases, notes, archived} */
route(peopleRoutes, "patch", "/people/:id", { body: (raw) => validatePerson(raw, false) }, async (c, input, id) => {
  const db = engineStore(c.env).db;
  const person = await updatePerson(db, id, input);
  return { person, settle: input.aliases ? await settleAfter(db) : null };
});

/** PUT /api/transactions/:id/split {people: [{personId, weight}], myWeight} -> split a cost you paid. Empty people = all yours again. */
route(peopleRoutes, "put", "/transactions/:id/split", { body: splitInput }, async (c, input, id) => {
  const db = engineStore(c.env).db;
  return { ...(await splitRow(db, id, input)), settle: input.people.length ? await settleAfter(db) : null };
});

// ---------- trips (tags) ----------

/** POST /api/trips {name, start?, end?, notes?} -> a new trip tag. */
route(peopleRoutes, "post", "/trips", {
  body: (raw) => validateTrip(raw, true),
}, async (c, input) => ({ trip: await createTrip(engineStore(c.env).db, input) }));

/** PATCH /api/trips/:id any of {name, start, end, notes} */
route(peopleRoutes, "patch", "/trips/:id", { body: (raw) => validateTrip(raw, false) }, async (c, input, id) => ({ trip: await updateTrip(engineStore(c.env).db, id, input) }));

/** DELETE /api/trips/:id -> the trip goes; its rows only lose the tag. */
route(peopleRoutes, "delete", "/trips/:id", {}, (c, _in, id) => deleteTrip(engineStore(c.env).db, id));

/** PUT /api/trips/:id/rows {ids} -> tag these rows with the trip. PUT /api/trips/none/rows {ids} takes the tag off. Returns the old tags. */
route(peopleRoutes, "put", "/trips/:id/rows", {
  body: (raw) => (Array.isArray(raw?.ids) && raw.ids.length && raw.ids.length <= 500 && raw.ids.every((x: unknown) => typeof x === "string" && UUID_RE.test(x)) ? (raw.ids as string[]) : "send {ids: [...]}"),
  ids: [],
}, (c, ids, id) => {
  if (id !== "none" && !UUID_RE.test(id)) throw new Error("bad id");
  return tagRows(engineStore(c.env).db, id === "none" ? null : id, ids);
});

/** GET /api/trips -> every trip, newest first (for pickers and the trip filter). */
peopleRoutes.get("/trips", async (c) => {
  const trips = await listTrips(engineStore(c.env).db);
  return c.json({ trips: trips.map(({ id, name, start, end, notes }) => ({ id, name, start, end, notes })) });
});

/** PUT /api/trips/:id/split {people, myWeight} -> split every cost tagged with the trip the same way. */
route(peopleRoutes, "put", "/trips/:id/split", { body: splitInput }, async (c, input, id) => {
  const db = engineStore(c.env).db;
  return { ...(await splitTrip(db, id, input)), settle: input.people.length ? await settleAfter(db) : null };
});

/**
 * POST /api/debts {personId, txnId} -> this row is money between you and them (a repayment, a loan).
 * POST /api/debts {personId, amount, note} -> write down something owed with no bank row.
 */
peopleRoutes.post("/debts", async (c) => {
  const body: any = await c.req.json().catch(() => ({}));
  if (typeof body.personId !== "string" || !UUID_RE.test(body.personId)) return c.json({ error: "personId is required" }, 400);
  try {
    const db = engineStore(c.env).db;
    if (typeof body.txnId === "string") {
      if (!UUID_RE.test(body.txnId)) return c.json({ error: "bad txnId" }, 400);
      return c.json(await assignRow(db, body.txnId, body.personId));
    }
    if (typeof body.amount !== "number" || !Number.isFinite(body.amount) || !body.amount || Math.abs(body.amount) > 1e6) return c.json({ error: "send txnId, or an amount" }, 400);
    if (typeof body.note !== "string" || !body.note.trim() || body.note.length > 300) return c.json({ error: "say what it was for (note)" }, 400);
    return c.json(await addManual(db, body.personId, body.amount, body.note.trim()));
  } catch (e) {
    return fail(c, e);
  }
});

/** DELETE /api/debts/:id -> take an entry back (a split comes off the row; a repayment's row goes back as it was). */
route(peopleRoutes, "delete", "/debts/:id", {}, (c, _in, id) => removeDebt(engineStore(c.env).db, id));
