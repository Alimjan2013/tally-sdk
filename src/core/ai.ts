/**
 * The one place that talks to an AI model, and the only one that knows whose it is: `askObject` for a structured answer
 * (Vercel AI SDK underneath), `askChoices` for a decisions endpoint. OpenAI unless `baseUrl` names another provider that
 * speaks the same API; one that doesn't needs its own AI SDK package, here and nowhere else.
 * Personal details in the text are swapped for placeholders here and put back in the answer (mask.ts).
 */
import { createOpenAI } from "@ai-sdk/openai";
import { APICallError, generateObject, NoObjectGeneratedError, type ModelMessage } from "ai";
import type { z } from "zod";
import { MASK_NOTE, masker } from "./mask";

const OPENAI = "https://api.openai.com/v1";
/** When no model is named. Another provider has other models, so there it has to be. */
const DEFAULT_MODEL = "gpt-5-mini";

export interface AiOptions {
  apiKey: string;
  /** Another provider's OpenAI-compatible API, e.g. "https://ai.example.com/v1". */
  baseUrl?: string;
  model?: string;
  fetch?: typeof fetch;
  /** Names never to send (namesOf in mask.ts), or how to get them: asked for only when there is text to send. */
  names?: string[] | (() => Promise<string[]>);
}

type Content = Extract<ModelMessage, { role: "user" }>["content"];
/** What the model reads: text, photos and files, or a value sent as JSON. */
export type UserContent = Content | { json: unknown };

const maskerFor = async (ai: AiOptions) => masker((typeof ai.names === "function" ? await ai.names() : ai.names) ?? []);

/** Ask the model; the answer is checked against `schema` (strict mode: no optional fields). */
export async function askObject<S extends z.ZodType>(
  ai: AiOptions,
  opts: { system: string; content: UserContent; schema: S; name: string },
): Promise<z.infer<S>> {
  const m = await maskerFor(ai);
  const c = opts.content;
  // Photos and files can't be masked: only their text parts change.
  const content: Content =
    typeof c === "string" ? m.mask(c) : Array.isArray(c) ? c.map((p) => (p.type === "text" ? { ...p, text: m.mask(p.text) } : p.type === "image" ? { ...p, providerOptions: { openai: { imageDetail: "high" } } } : p)) : JSON.stringify(m.mask(c.json));
  if (ai.baseUrl && !ai.model) throw new Error("Name a model (AI_MODEL): this AI provider has no default one here.");
  const provider = createOpenAI({ apiKey: ai.apiKey, baseURL: ai.baseUrl || OPENAI, fetch: ai.fetch });
  try {
    const res = await generateObject({
      model: provider.chat(ai.model || DEFAULT_MODEL),
      system: m.used() ? `${opts.system}\n\n${MASK_NOTE}` : opts.system,
      messages: [{ role: "user", content }],
      schema: opts.schema,
      schemaName: opts.name,
      maxRetries: 0,
    });
    if (res.finishReason === "content-filter") throw new Error("The model declined to read this input.");
    return m.restore(res.object) as z.infer<S>;
  } catch (e) {
    if (APICallError.isInstance(e)) throw new Error(`AI model ${e.statusCode}: ${e.message.slice(0, 300)}`);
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

/** Ask a decisions endpoint (one choice per question; OpenAI has one): its status and raw answer. */
export async function askChoices(ai: AiOptions, body: ChoiceRequest): Promise<{ status: number; ok: boolean; data: any }> {
  const m = await maskerFor(ai);
  const questions = m.mask(body.questions);
  const res = await (ai.fetch ?? fetch)(`${(ai.baseUrl || OPENAI).replace(/\/$/, "")}/decisions`, {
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

/** The server's settings for the model. */
export interface AiEnv {
  AI_API_KEY?: string;
  AI_MODEL?: string;
  /** Another provider than OpenAI. */
  AI_BASE_URL?: string;
  /** A model for the decisions endpoint, where the provider has one. */
  DECISIONS_MODEL?: string;
  /** The key's older name. */
  OPENAI_API_KEY?: string;
}

/** The key, or undefined when no model is set up. The older name is OpenAI's own key: never sent to another provider. */
export const aiKey = (env: AiEnv) => env.AI_API_KEY || (env.AI_BASE_URL ? undefined : env.OPENAI_API_KEY) || undefined;

/** Who receives what the model reads, for a privacy page: follows the setting, so it can't name the wrong one. */
export const aiProvider = (env: AiEnv) => (env.AI_BASE_URL ? new URL(env.AI_BASE_URL).hostname : "OpenAI");
