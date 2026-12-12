/**
 * One way to ask an OpenAI model for a structured answer (Vercel AI SDK underneath).
 * Replaces the hand-written fetch + error text + JSON parsing each caller used to carry.
 */
import { createOpenAI } from "@ai-sdk/openai";
import { APICallError, generateObject, NoObjectGeneratedError, type ModelMessage } from "ai";
import type { z } from "zod";

export interface OpenAIOptions {
  apiKey: string;
  model?: string;
  fetch?: typeof fetch;
}

export type UserContent = Extract<ModelMessage, { role: "user" }>["content"];

/** Ask the model; the answer is checked against `schema` (OpenAI strict mode: no optional fields). */
export async function askObject<S extends z.ZodType>(
  ai: OpenAIOptions,
  opts: { system: string; content: UserContent; schema: S; name: string; fallbackModel: string },
): Promise<z.infer<S>> {
  const openai = createOpenAI({ apiKey: ai.apiKey, fetch: ai.fetch });
  try {
    const res = await generateObject({
      model: openai.chat(ai.model || opts.fallbackModel),
      system: opts.system,
      messages: [{ role: "user", content: opts.content }],
      schema: opts.schema,
      schemaName: opts.name,
      maxRetries: 0,
    });
    if (res.finishReason === "content-filter") throw new Error("The model declined to read this input.");
    return res.object as z.infer<S>;
  } catch (e) {
    if (APICallError.isInstance(e)) throw new Error(`OpenAI ${e.statusCode}: ${e.message.slice(0, 300)}`);
    if (NoObjectGeneratedError.isInstance(e)) {
      if (e.finishReason === "length") throw new Error("The answer was too long to read in one go");
      throw new Error("The model gave an unexpected answer (not the expected shape)");
    }
    throw e;
  }
}
