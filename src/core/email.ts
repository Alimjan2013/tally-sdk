/**
 * Receipts by email. Forward an invoice, booking or receipt to tally's address (Cloudflare Email
 * Routing sends it to this Worker): its text, photos and PDFs are read as one payment document,
 * saved, and linked to the bank row like a photo from the Shortcut.
 */
import PostalMime from "postal-mime";
import { IMAGE_TYPES, MAX_PHOTOS, type DocInput, type ImageType, type Pdf, type Photo } from "./receipts";

export interface EmailEnv {
  /** The first user's own addresses, comma-separated: receipts from them are theirs. Anyone else sends from their account's verified address. */
  RECEIPT_SENDERS?: string;
}

const MAX_ATTACHMENT = 10 * 1024 * 1024;

export const senders = (env: EmailEnv) =>
  (env.RECEIPT_SENDERS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

/** Lower-case, without a +tag (Gmail's auto-forward sends as you+caf_=…@gmail.com). */
export const plain = (a: string) => a.trim().toLowerCase().replace(/\+[^@]*@/, "@");

/**
 * Only the envelope sender counts: it is the account that sent (or forwarded) the mail, and SPF
 * checks it. The From header is the shop's on a forward, and anyone can write your address there.
 */
export function senderAllowed(env: EmailEnv, envelopeFrom: string): boolean {
  return !!envelopeFrom && senders(env).map(plain).includes(plain(envelopeFrom));
}

/** Gmail asks the new address to confirm forwarding: that mail must reach a person, not the reader. */
export const isForwardingConfirmation = (subject: string, from: string) =>
  /forwarding confirmation|vahvistus.*edelleenl|confirm.*forward/i.test(subject) || /forwarding-noreply@google\.com/i.test(from);

/** Plain text from HTML (only used when an email has no text part). */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

export interface ParsedEmail {
  subject: string;
  from: string;
  messageId?: string;
  /** The email's own References header (a reply must repeat it, then add messageId). */
  references?: string;
  date?: string;
  doc: DocInput;
  /** Attachments left out (too big, or a kind the reader can't use). */
  skipped: string[];
}

const toBuf = (c: ArrayBuffer | Uint8Array | string): ArrayBuffer =>
  typeof c === "string" ? new TextEncoder().encode(c).buffer as ArrayBuffer : c instanceof Uint8Array ? (c.buffer.slice(c.byteOffset, c.byteOffset + c.byteLength) as ArrayBuffer) : c;

export async function parseEmail(raw: ArrayBuffer | string): Promise<ParsedEmail> {
  const mail = await PostalMime.parse(raw);
  const photos: Photo[] = [];
  const pdfs: Pdf[] = [];
  const skipped: string[] = [];
  for (const a of mail.attachments ?? []) {
    const name = a.filename || a.mimeType;
    const data = toBuf(a.content);
    if (a.related && a.mimeType.startsWith("image/")) continue; // logos and pictures inside the HTML
    if (data.byteLength > MAX_ATTACHMENT) {
      skipped.push(`${name} (over 10 MB)`);
      continue;
    }
    const type = (a.mimeType === "image/jpg" ? "image/jpeg" : a.mimeType) as ImageType;
    if (IMAGE_TYPES.includes(type) && photos.length < MAX_PHOTOS) photos.push({ data, type });
    else if (a.mimeType === "application/pdf" || /\.pdf$/i.test(a.filename ?? "")) pdfs.push({ name: a.filename || "document.pdf", data });
    else skipped.push(name);
  }
  const body = (mail.text && mail.text.trim()) || (mail.html ? htmlToText(mail.html) : "");
  const subject = mail.subject ?? "";
  const from = mail.from && "address" in mail.from ? (mail.from.address ?? "") : "";
  return {
    subject,
    from,
    messageId: mail.messageId,
    references: mail.references,
    date: mail.date,
    doc: { text: `Subject: ${subject}\nFrom: ${from}${mail.date ? `\nSent: ${mail.date}` : ""}\n\n${body}`, photos, pdfs },
    skipped,
  };
}

/** A short plain-text reply telling the sender what tally did with the email. */
export function replyText(result: { status: string; message: string }, skipped: string[]): string {
  const lines = [result.message];
  if (skipped.length) lines.push("", `Not read: ${skipped.join(", ")}.`);
  lines.push("", "— tally");
  return lines.join("\n");
}

/** A minimal RFC 5322 reply (Cloudflare's message.reply needs the raw message). */
/** References for a reply: the original's References, then its Message-ID (Cloudflare checks this). */
export const replyReferences = (references: string | undefined, messageId: string | undefined) =>
  [...(references ?? "").split(/\s+/), messageId ?? ""].filter(Boolean).filter((id, i, all) => all.indexOf(id) === i).join(" ");

export function buildReply(opts: { from: string; to: string; subject: string; inReplyTo?: string; references?: string; text: string; now?: Date }): string {
  const subject = /^re:/i.test(opts.subject) ? opts.subject : `Re: ${opts.subject || "your receipt"}`;
  const domain = opts.from.split("@")[1] ?? "tally";
  const headers = [
    `From: tally <${opts.from}>`,
    `To: ${opts.to}`,
    `Subject: =?UTF-8?B?${btoa(String.fromCharCode(...new TextEncoder().encode(subject)))}?=`,
    `Date: ${(opts.now ?? new Date()).toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    ...(opts.inReplyTo ? [`In-Reply-To: ${opts.inReplyTo}`, `References: ${replyReferences(opts.references, opts.inReplyTo)}`] : []),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: 8bit",
  ];
  return `${headers.join("\r\n")}\r\n\r\n${opts.text.replace(/\r?\n/g, "\r\n")}\r\n`;
}
