import { afterEach, describe, expect, it, vi } from "vitest";
import { buildReply, htmlToText, isForwardingConfirmation, parseEmail, replyReferences } from "../src/core/email";
import { readReceipt } from "../src/core/receipts";
import { sharedByFromSubject } from "../src/server/ledger";
import { ledgerOf, memoryFiles, OWNER, testApp } from "./helpers/app";

const pdf = btoa("%PDF-1.4 fake invoice");
const png = btoa("\x89PNG fake logo");
const raw = [
  "From: Norwegian <noreply@norwegian.com>",
  "To: receipts@tally.example",
  "Subject: Fwd: Your booking LX4Q2 - shared by 4",
  "Message-ID: <abc@mail.example>",
  "Date: Mon, 30 Nov 2026 10:00:00 +0000",
  "MIME-Version: 1.0",
  'Content-Type: multipart/mixed; boundary="b1"',
  "",
  "--b1",
  'Content-Type: multipart/related; boundary="b2"',
  "",
  "--b2",
  "Content-Type: text/html; charset=utf-8",
  "",
  "<html><body><p>Thank you&nbsp;for flying.</p><p>Total: 1&nbsp;631,00 &euro;</p><img src=\"cid:logo\"></body></html>",
  "--b2",
  "Content-Type: image/png",
  "Content-ID: <logo>",
  "Content-Transfer-Encoding: base64",
  "",
  png,
  "--b2--",
  "--b1",
  'Content-Type: application/pdf; name="invoice.pdf"',
  'Content-Disposition: attachment; filename="invoice.pdf"',
  "Content-Transfer-Encoding: base64",
  "",
  pdf,
  "--b1",
  'Content-Type: application/zip; name="x.zip"',
  'Content-Disposition: attachment; filename="x.zip"',
  "Content-Transfer-Encoding: base64",
  "",
  btoa("zip"),
  "--b1--",
  "",
].join("\r\n");

describe("receipt email", () => {
  it("reads the text, keeps the PDF, drops the inline logo and lists what it can't read", async () => {
    const m = await parseEmail(raw);
    expect(m.subject).toBe("Fwd: Your booking LX4Q2 - shared by 4");
    expect(m.from).toBe("noreply@norwegian.com");
    expect(m.doc.text).toContain("Total: 1 631,00");
    expect(m.doc.photos).toHaveLength(0);
    expect(m.doc.pdfs!.map((p) => p.name)).toEqual(["invoice.pdf"]);
    expect(m.skipped).toEqual(["x.zip"]);
    expect(sharedByFromSubject(m.subject)).toBe(4);
    expect(sharedByFromSubject("Re: lunch")).toBeUndefined();
  });

  it("sends the email text and the PDF to the model together", async () => {
    const m = await parseEmail(raw);
    let body: any;
    const f = (async (_u: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      const receipt = { kind: "booking", summary: "Flights Oslo–Rome", incoming: false, store: "Norwegian", date: "2026-11-20", currency: "EUR", reference: "ABC123", dueDate: null, paidOtherwise: [], total: 412, items: [{ item: "Flights", original: "", price: 412, discount: false, subCategory: "Travel" }] };
      return Response.json({ id: "x", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(receipt) }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    }) as unknown as typeof fetch;
    const r = await readReceipt({ apiKey: "k", fetch: f }, m.doc);
    expect(r.total).toBe(412);
    const parts = body.messages[1].content;
    expect(parts[0].text).toContain("It came by email");
    // Not the file's own name: it can hold a person's name or an order number.
    expect(parts[1]).toMatchObject({ type: "file", file: { filename: "document-1.pdf" } });
    expect(parts[1].file.file_data.startsWith("data:application/pdf;base64,")).toBe(true);
  });

  it("writes a plain reply in the same thread", () => {
    const r = buildReply({ from: "receipts@tally.example", to: "robin@example.com", subject: "Fwd: Booking", inReplyTo: "<abc@mail.example>", text: "Linked.\n— tally", now: new Date("2026-11-30T10:00:00Z") });
    expect(r).toContain("In-Reply-To: <abc@mail.example>");
    expect(r).toContain("To: robin@example.com");
    expect(r).toContain("\r\n\r\nLinked.\r\n— tally");
    expect(htmlToText("<p>a&amp;b</p><br>c")).toBe("a&b\nc");
    expect(htmlToText("&#128512;&#99999999;")).toBe("😀");
  });
});

describe("an email that comes in", () => {
  afterEach(() => (vi.unstubAllGlobals(), vi.restoreAllMocks()));
  const mail = (from: string, text = raw) => ({ from, to: "receipts@tally.example", raw: new TextEncoder().encode(text).buffer as ArrayBuffer });
  const answer = (receipt: object) => async () => Response.json({ id: "x", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(receipt) }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  const booking = { kind: "booking", summary: "Flights Oslo–Rome", incoming: false, store: "Norwegian", date: "2026-11-20", currency: "EUR", reference: "ABC123", dueDate: null, paidOtherwise: [], total: 1631, items: [{ item: "Flights", original: "", price: 1631, discount: false, subCategory: "Travel" }] };
  const known: Record<string, string> = { "robin@example.com": OWNER, "bea@example.com": ledgerOf("bea") };
  const start = async (files = memoryFiles()) => ({ files, app: await testApp({ files, settings: { AI_API_KEY: "k" }, ledgerOfSender: async (address) => known[address] ?? null }) });

  it("is saved in the ledger of who sent it, with the original kept, and answered", async () => {
    vi.stubGlobal("fetch", answer(booking));
    const { app, files } = await start();
    // Gmail's own forwarding adds a +tag and capitals.
    const res = await app.front.mail(mail("Bea+caf_=receipts=tally.example@Example.com"));
    expect((res as { reply: string }).reply).toContain("In-Reply-To: <abc@mail.example>");
    const receipts = async (id: string) => (await app.store(id).store.load()).facts.filter((f) => f.type === "document" && f.source === "email");
    const [saved] = await receipts(ledgerOf("bea"));
    expect(saved).toMatchObject({ amount: 1631, currency: "EUR" });
    expect(await receipts(OWNER)).toEqual([]);
    const kept = (await files.list(`documents/${ledgerOf("bea")}/`)).map((f) => f.key.split("/").pop());
    expect(kept).toEqual(["invoice.pdf", "mail.eml"]);
  });

  it("is passed on, unread, when nobody here sent it", async () => {
    const asked = vi.fn();
    vi.stubGlobal("fetch", asked);
    const { app, files } = await start();
    expect(await app.front.mail(mail("spam@x.test"))).toEqual({ forward: true });
    expect(await app.front.mail(mail(""))).toEqual({ forward: true });
    expect(asked).not.toHaveBeenCalled();
    expect(await files.list("documents/")).toEqual([]);
  });

  it("is passed on when it is Gmail asking to confirm the forwarding", async () => {
    const { app } = await start();
    expect(await app.front.mail(mail("robin@example.com", raw.replace(/Subject: .*/, "Subject: (#123) Gmail Forwarding Confirmation - Receive Mail from x")))).toEqual({ forward: true });
    expect(isForwardingConfirmation("Hello", "forwarding-noreply@google.com")).toBe(true);
  });

  it("says so in the reply when it couldn't be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 400 }));
    const { app } = await start();
    expect(((await app.front.mail(mail("robin@example.com"))) as { reply: string }).reply).toContain("Not saved");
  });
});

describe("replyReferences", () => {
  it("repeats the original chain, then the Message-ID", () => {
    expect(replyReferences("<a@ses>", "<b@gmail>")).toBe("<a@ses> <b@gmail>");
    expect(replyReferences(undefined, "<b@gmail>")).toBe("<b@gmail>");
    expect(replyReferences("<a@x>  <b@gmail>", "<b@gmail>")).toBe("<a@x> <b@gmail>");
  });
});
