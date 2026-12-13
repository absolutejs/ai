import { testInputCapacity } from "./contextFixture";
import { expect, test } from "bun:test";
import { resolveRenderers } from "../src/ai/htmxRenderers";
import { streamAIToSSE } from "../src/ai/streamAIToSSE";
import type { AIChunk, AIProviderConfig, AIProviderStreamParams } from "../types/ai";

/* A builder that stopped with a required check missing used to end the
 * stream; the caller started a fresh request, and the model re-read its
 * files to rebuild the context it had just had (Karl Schlegel's build,
 * 2026-12-12). beforeComplete keeps the same stream going instead. */
const scripted = (replies: string[], seen: AIProviderStreamParams[]): AIProviderConfig => ({
  inputCapacity: testInputCapacity,
  stream: (params) => {
    seen.push({ ...params, messages: [...params.messages] });
    const reply = replies[seen.length - 1] ?? "done";

    return (async function* () {
      yield { content: reply, type: "text" } as AIChunk;
      yield { type: "done", usage: { inputTokens: 1, outputTokens: 1 } } as AIChunk;
    })();
  },
});

const run = async (provider: AIProviderConfig, beforeComplete: (text: string) => string | undefined) => {
  const events: string[] = [];
  for await (const event of streamAIToSSE("c", "m", {
    beforeComplete,
    messages: [{ content: "Add an admin page", role: "user" }],
    model: "claude-sonnet-4-6",
    provider,
    structuredEvents: true,
  }, resolveRenderers())) events.push(event.event);

  return events;
};

test("a follow-up from beforeComplete runs another turn with the reply and the follow-up in context", async () => {
  const seen: AIProviderStreamParams[] = [];
  const asked: string[] = [];
  const events = await run(scripted(["Admin page added.", "Checked the data. Done."], seen), (text) => {
    asked.push(text);

    return asked.length === 1 ? "The data check has not run yet. Run it, then finish." : undefined;
  });

  expect(seen).toHaveLength(2);
  expect(seen[1]!.messages.slice(-2)).toEqual([
    { content: [{ content: "Admin page added.", type: "text" }], role: "assistant" },
    { content: "The data check has not run yet. Run it, then finish.", role: "user" },
  ]);
  expect(asked).toHaveLength(2);
  expect(events.filter((event) => event === "complete")).toHaveLength(1);
  expect(events.at(-1)).toBe("complete");
});

test("returning nothing completes as before", async () => {
  const seen: AIProviderStreamParams[] = [];
  const events = await run(scripted(["All done."], seen), () => undefined);

  expect(seen).toHaveLength(1);
  expect(events.at(-1)).toBe("complete");
});
