import { test, expect } from "bun:test";
import { aiChat } from "../src/plugins/aiChat";
import { testInputCapacity } from "./contextFixture";
test("WebSocket disconnect cancels active and queued turns on that socket", async () => {
  const started = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const queued = Promise.withResolvers<void>();
  let calls = 0;
  const app = aiChat({
    model: "fixture",
    provider: () => ({
      inputCapacity: testInputCapacity,
      async *stream({ signal }) {
        calls++;
        started.resolve();
        await new Promise<void>((resolve) =>
          signal!.addEventListener(
            "abort",
            () => {
              stopped.resolve();
              resolve();
            },
            { once: true },
          ),
        );
        yield { type: "done" };
      },
    }),
  }).listen({ hostname: "127.0.0.1", port: 0 });
  const ws = new WebSocket("ws://127.0.0.1:" + app.server!.port + "/chat");
  try {
    const send = (id: string) =>
      ws.send(
        JSON.stringify({
          type: "message",
          content: "hi",
          conversationId: "chat",
          messageId: id,
        }),
      );
    ws.onopen = () => send("first");
    ws.onmessage = (e) => {
      if (String(e.data).includes("turn_queued")) queued.resolve();
    };
    await started.promise;
    send("second");
    await queued.promise;
    ws.close();
    await stopped.promise;
    await Bun.sleep(30);
    expect(calls).toBe(1);
  } finally {
    ws.close();
    await app.stop(true);
  }
}, 3000);
