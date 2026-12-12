import { describe, expect, it } from "vitest";
import { validatePatch } from "../src/core/ledger";
import { bankText } from "../src/core/report";
import { rowNameFor } from "../src/core/row-name";
import { formPhotos, withLink } from "../src/worker/routes/receipts";

describe("undo of row edits", () => {
  it("accepts kind null so an edit on a row without a kind can be taken back", () => {
    expect(validatePatch({ kind: null })).toEqual({ kind: null });
    expect(validatePatch({ kind: "Food" })).toMatch(/kind must be one of/);
  });
});


describe("Shortcut answer", () => {
  const o = "https://tally.example";
  it("links a linked receipt to its payment and a waiting one to the Receipts page", () => {
    expect(withLink({ status: "linked", message: "Saved.", receiptId: "r1", payment: { id: "p1" } }, o)).toMatchObject({ link: `${o}/transactions?row=p1`, message: `Saved. Check or remove it: ${o}/transactions?row=p1` });
    expect(withLink({ status: "waiting", message: "Saved.", receiptId: "r1" }, o).link).toBe(`${o}/inbox?receipt=r1`);
    expect(withLink({ status: "empty", message: "No payment found." }, o)).toEqual({ status: "empty", message: "No payment found." });
  });
});

describe("POST /api/receipts/auto", () => {
  it("answers 200 with status error instead of an error code, so Shortcuts shows the message", async () => {
    const { default: api } = await import("../src/worker/api");
    const res = await api.request("/receipts/auto?sharedBy=many", { method: "POST", headers: { "Content-Type": "text/plain", Authorization: "Bearer x" }, body: "K-Market 3,20" }, { API_TOKEN: "x", DATABASE_URL: "postgres://unused" } as any);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "error", message: "SharedBy must be a whole number from 1 to 20." });
  });
});

describe("several photos of one receipt", () => {
  const req = (form: FormData) => new Request("https://t/api/receipts/read", { method: "POST", body: form });
  const img = (b: number, type = "image/jpeg") => new File([new Uint8Array([b])], `p${b}`, { type });
  it("keeps every photo in the order sent, and text fields apart", async () => {
    const form = new FormData();
    form.append("photo", img(1));
    form.append("photo", img(2, "image/png"));
    form.append("SharedBy", "2");
    const r = await formPhotos(req(form));
    if (typeof r === "string") throw new Error(r);
    expect(r.photos.map((p) => [new Uint8Array(p.data)[0], p.type])).toEqual([[1, "image/jpeg"], [2, "image/png"]]);
    expect(r.fields).toEqual({ SharedBy: "2" });
  });
  it("refuses files that are not photos, and too many photos", async () => {
    const bad = new FormData();
    bad.append("photo", new File(["x"], "a.pdf", { type: "application/pdf" }));
    expect(await formPhotos(req(bad))).toMatch(/not a JPEG/);
    const lots = new FormData();
    for (let i = 0; i < 9; i++) lots.append("photo", img(i));
    expect(await formPhotos(req(lots))).toMatch(/at most 8/);
  });
});

describe("renaming a row", () => {
  it("accepts a name", () => {
    expect(validatePatch({ name: "  Flights to Lisbon " })).toEqual({ name: "Flights to Lisbon" });
    expect(validatePatch({ name: "" })).toMatch(/name must be/);
  });
  it("matching and rules still go by the bank's text", () => {
    expect(bankText({ name: "Flights", bankName: "NORWEGIAN" })).toBe("NORWEGIAN");
    expect(bankText({ name: "Prisma" })).toBe("Prisma");
  });
});

describe("naming the bank row from its receipt", () => {
  it("uses the company and what it was for, but leaves shop receipts alone", () => {
    expect(rowNameFor({ store: "Norwegian", summary: "Flights Helsinki–Lisbon return, 15–24 Dec, 4 adults.", kind: "booking" })).toBe("Norwegian – Flights Helsinki–Lisbon return, 15–24 Dec, 4 adults");
    expect(rowNameFor({ store: "OpenAI", summary: "OpenAI API credit top-up", kind: "invoice" })).toBe("OpenAI API credit top-up");
    expect(rowNameFor({ store: "Prisma", summary: "Groceries", kind: "receipt" })).toBe("");
    expect(rowNameFor({ store: "Prisma", summary: "Groceries" })).toBe("");
  });
});

it("names the Norwegian booking without the company's legal name or the card", () => {
  expect(
    rowNameFor({ kind: "booking", store: "Norwegian Air Shuttle AOC AS", summary: "Norwegian round-trip flights from Helsinki to Lisbon, 15–24 Dec 2026, 4 adults, ref ABC123, Visa *2222" }),
  ).toBe("Norwegian round-trip flights from Helsinki to Lisbon, 15–24 Dec 2026, 4 adults, ref ABC123");
  expect(rowNameFor({ kind: "invoice", store: "OpenAI", summary: "API credit top-up, card *1111" })).toBe("OpenAI – API credit top-up");
});
