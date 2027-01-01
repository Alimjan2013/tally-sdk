/** The AI model can be anyone's: which one is a setting, never code (core/ai.ts). */
import { expect, it } from "vitest";
import { aiKey, aiProvider } from "../src/core/ai";
import { aiAsker } from "../src/core/engine/engine";
import { readReceipt } from "../src/core/receipts";
import { chatReply } from "./helpers/openai";

const read = { kind: "receipt", summary: "Groceries", incoming: false, store: "Corner Foods", date: "2026-11-02", currency: "EUR", total: 3, reference: null, dueDate: null, paidOtherwise: [], items: [] };

it("asks the provider at the address it is given", async () => {
  const urls: string[] = [];
  const f = (async (url: string) => (urls.push(String(url)), chatReply(JSON.stringify(read)))) as unknown as typeof fetch;
  const ai = { apiKey: "k", baseUrl: "https://ai.example.com/v1", model: "other-1", fetch: f };
  await readReceipt(ai, "Corner Foods 3.00");
  await aiAsker({ ...ai, decisionsModel: "d" })!([{ id: "a", name: "KIOSK", amountHome: -3 } as any], ["Food"], {}, new Map()).catch(() => {});
  expect(urls).toEqual(["https://ai.example.com/v1/chat/completions", "https://ai.example.com/v1/decisions", "https://ai.example.com/v1/chat/completions"]);
});

it("needs a model named for another provider: the default one is OpenAI's", async () => {
  await expect(readReceipt({ apiKey: "k", baseUrl: "https://ai.example.com/v1" }, "x")).rejects.toThrow("AI_MODEL");
});

it("never gives OpenAI's key to another provider, and names who receives the data", () => {
  expect(aiKey({ OPENAI_API_KEY: "old" })).toBe("old");
  expect(aiKey({ OPENAI_API_KEY: "old", AI_API_KEY: "new" })).toBe("new");
  expect(aiKey({ OPENAI_API_KEY: "old", AI_BASE_URL: "https://ai.example.com/v1" })).toBeUndefined();
  expect(aiProvider({})).toBe("OpenAI");
  expect(aiProvider({ AI_BASE_URL: "https://ai.example.com/v1" })).toBe("ai.example.com");
});
