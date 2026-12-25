/** A complete chat-completion response (the AI SDK checks the whole shape, not just the answer). */
export const chatReply = (content: string, init?: ResponseInit) =>
  new Response(
    JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion",
      created: 1,
      model: "m",
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
    init,
  );
