import { expect, test } from "bun:test";
import { anthropic } from "../src/ai/providers/anthropic";
import { openaiResponses } from "../src/ai/providers/openaiResponses";
import { normalizeProviderSSE, providerEvents } from "../src/ai/sse";
import { choiceCard, createUiCards } from "../src/ai/ui";
import { streamAIWithTools } from "../src/ai/streamAIWithTools";

const response = (text: string) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const byte of new TextEncoder().encode(text))
          c.enqueue(Uint8Array.of(byte));
        c.close();
      },
    }),
    { headers: { "Content-Type": "text/event-stream; charset=utf-8" } },
  );
const input = {
  title: "Choose",
  options: [{ id: "a", label: "A" }],
  submit: { label: "Send", tool: "reply_to_question", input: {} },
};
const frame = (event: string, data: unknown) =>
  "event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n";
const wire =
  ': hi\r\nevent:content_block_start\r\ndata:{"content_block":{"type":"text","text":"A "}}\r\n\r\n' +
  'event:content_block_delta\rdata:{"delta":\rdata:{"type":"text_delta","text":"café 🤝"}}\r\r' +
  frame("content_block_stop", {}) +
  frame("content_block_start", {
    content_block: { id: "one", name: "render_choice", type: "tool_use" },
  }) +
  frame("content_block_delta", {
    delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
  }) +
  frame("content_block_stop", {}) +
  frame("message_stop", {});
test("Anthropic keeps mixed SSE text before a terminal choice", async () => {
  const provider = anthropic({
    apiKey: "fixture",
    fetch: async () => response(wire),
  });
  const events = [];
  for await (const event of streamAIWithTools({
    provider,
    model: "claude-sonnet-4-6",
    contextPolicy: false,
    messages: [{ role: "user", content: "Help" }],
    tools: createUiCards([choiceCard]).tools,
    stopAfterToolTurn: ["render_choice"],
  }))
    events.push(event);
  expect(
    events
      .filter((e) => e.type === "text")
      .map((e) => e.content)
      .join(""),
  ).toBe("A café 🤝");
  expect(events.at(-1)).toMatchObject({
    type: "done",
    text: "A café 🤝",
    toolCalls: [{ name: "render_choice", input }],
  });
});
test("Responses accepts compact, split and data-only events", async () => {
  const provider = openaiResponses({
    apiKey: "fixture",
    fetch: async () =>
      response(
        'data:{"type":"response.output_text.delta","delta":"ok"}\r\n\r\nevent:response.completed\rdata:{"response":{}}\r\r',
      ),
  });
  const events = [];
  for await (const event of provider.stream({
    model: "gpt-4.1",
    messages: [{ role: "user", content: "hi" }],
  }))
    events.push(event);
  expect(events).toContainEqual({ type: "text", content: "ok" });
  expect(events.at(-1)?.type).toBe("done");
});
test("compatibility transport emits initial text once for delta-only readers and preserves the card", async () => {
  const result = await normalizeProviderSSE(response(wire), "anthropic").text();
  expect(result).toContain(
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"A "}}',
  );
  expect(result).toContain("café 🤝");
  expect(result).toContain("render_choice");
  expect(result).toEndWith("event: message_stop\ndata: {}\n\n");
});
test("a broken or partial event cannot authorize the next tool", async () => {
  for (const data of ['data: {"type":"ping"}\n\n', "data: {bad}\n\n" + wire]) {
    await expect(
      normalizeProviderSSE(response(data), "anthropic").text(),
    ).rejects.toThrow();
  }
});
test("compact OpenAI records do not wait for a blank separator", async () => {
  const events = [];
  for await (const item of providerEvents(
    response('data:{"a":1}\ndata:{"b":2}\ndata:[DONE]').body ??
      new ReadableStream(),
    undefined,
    true,
  ))
    events.push(item.data);
  expect(events).toEqual(['{"a":1}', '{"b":2}', "[DONE]"]);
});
test("non-SSE responses pass through and consumer cancellation closes the provider", async () => {
  const json = Response.json({});
  expect(normalizeProviderSSE(json, "responses")).toBe(json);
  let cancelled = false;
  const raw = new Response(
    new ReadableStream({
      cancel() {
        cancelled = true;
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
  await normalizeProviderSSE(raw, "openai").body?.cancel();
  expect(cancelled).toBe(true);
});
