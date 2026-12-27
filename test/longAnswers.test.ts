import { expect, test } from "bun:test";
import { providerReader } from "../src/ai/providerBody";

const streamOf = (text: string) => new Response(text).body!;

const readAll = async (body: ReadableStream<Uint8Array>) => {
  const reader = providerReader(body);
  let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) return bytes;
      bytes += part.value.length;
    }
  } finally {
    reader.releaseLock();
  }
};

test("a 32,000-token answer sent one token an event is read to its end", async () => {
  const answer =
    `event: chunk\ndata: {"type":"text","content":"word"}\n\n`.repeat(32_000);
  expect(await readAll(streamOf(answer))).toBe(answer.length);
});

test("a flood of empty lines is still refused", async () => {
  await expect(readAll(streamOf("\n".repeat(1_048_577)))).rejects.toThrow(
    "record limit",
  );
});
