/**
 * The one place that talks to OpenAI: `askObject` for a structured answer (Vercel AI SDK underneath), `askChoices` for
 * the Decisions API. Personal details in the text are swapped for placeholders here and put back in the answer (mask.ts).
 */
import { createOpenAI } from "@ai-sdk/openai";
import { APICallError, generateObject, NoObjectGeneratedError, type ModelMessage } from "ai";
import type { z } from "zod";
import { MASK_NOTE, masker } from "./mask";

export interface OpenAIOptions {
  apiKey: string;
  model?: string;
  fetch?: typeof fetch;
  /** Names never to send (namesOf in mask.ts), or how to get them: asked for only when there is text to send. */
  names?: string[] | (() => Promise<string[]>);
}

type Content = Extract<ModelMessage, { role: "user" }>["content"];
/** What the model reads: text, photos and files, or a value sent as JSON. */
export type UserContent = Content | { json: unknown };

const maskerFor = async (ai: OpenAIOptions) => masker((typeof ai.names === "function" ? await ai.names() : ai.names) ?? []);

/** Ask the model; the answer is checked against `schema` (OpenAI strict mode: no optional fields). */
export async function askObject<S extends z.ZodType>(
  ai: OpenAIOptions,
  opts: { system: string; content: UserContent; schema: S; name: string; fallbackModel: string },
): Promise<z.infer<S>> {
  const m = await maskerFor(ai);
  const c = opts.content;
  // Photos and files can't be masked: only their text parts change.
  const content: Content =
    typeof c === "string" ? m.mask(c) : Array.isArray(c) ? c.map((p) => (p.type === "text" ? { ...p, text: m.mask(p.text) } : p)) : JSON.stringify(m.mask(c.json));
  const openai = createOpenAI({ apiKey: ai.apiKey, fetch: ai.fetch });
  try {
    const res = await generateObject({
      model: openai.chat(ai.model || opts.fallbackModel),
      system: m.used() ? `${opts.system}\n\n${MASK_NOTE}` : opts.system,
      messages: [{ role: "user", content }],
      schema: opts.schema,
      schemaName: opts.name,
      maxRetries: 0,
    });
    if (res.finishReason === "content-filter") throw new Error("The model declined to read this input.");
    return m.restore(res.object) as z.infer<S>;
  } catch (e) {
    if (APICallError.isInstance(e)) throw new Error(`OpenAI ${e.statusCode}: ${e.message.slice(0, 300)}`);
    if (NoObjectGeneratedError.isInstance(e)) {
      if (e.finishReason === "length") throw new Error("The answer was too long to read in one go");
      throw new Error("The model gave an unexpected answer (not the expected shape)");
    }
    throw e;
  }
}

export interface ChoiceRequest {
  model: string;
  input: string;
  questions: { type: string; name: string; instructions: string; choices: { value: string; description: string }[] }[];
}

/** Ask the Decisions API (one choice per question): its status and raw answer. */
export async function askChoices(ai: OpenAIOptions, body: ChoiceRequest): Promise<{ status: number; ok: boolean; data: any }> {
  const m = await maskerFor(ai);
  const questions = m.mask(body.questions);
  const res = await (ai.fetch ?? fetch)("https://api.openai.com/v1/decisions", {
    method: "POST",
    headers: { Authorization: `Bearer ${ai.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, input: m.used() ? `${body.input}\n\n${MASK_NOTE}` : body.input, questions }),
  });
  const text = await res.text().catch(() => "");
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = { text };
  }
  return { status: res.status, ok: res.ok, data: m.restore(data) };
}
