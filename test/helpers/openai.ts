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

/** A complete Responses API reply holding these output items. */
export const responsesReply = (output: unknown[]) =>
  new Response(
    JSON.stringify({
      id: "resp_test",
      object: "response",
      created_at: 1,
      model: "m",
      status: "completed",
      output: [{ type: "reasoning", id: "rs_1", summary: [] }, ...output],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    }),
    { status: 200 },
  );
