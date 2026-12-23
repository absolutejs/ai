import { providerReader } from "./providerBody";

const completeObject = (value: string) => {
  if (!value.trimEnd().endsWith("}")) return false;
  try {
    return Boolean(JSON.parse(value));
  } catch {
    return false;
  }
};
const MAX_FRAME = 4194304;
type Frame = { event: string; data: string };
// A CR ends a line immediately. Only swallow the following LF, even if it
// arrives on another read. Keep partial UTF-8 in the decoder.
const parser = (lineEvents: boolean) => {
  let line = "",
    skipLF = false,
    event = "",
    size = 0;
  let data: string[] = [];
  const endLine = (): Frame | undefined => {
    const field = line;
    line = "";
    if (!field) {
      const frame = data.length ? { event, data: data.join("\n") } : undefined;
      data = [];
      event = "";
      size = 0;
      return frame;
    }
    const colon = field.indexOf(":");
    const key = colon < 0 ? field : field.slice(0, colon);
    const value = colon < 0 ? "" : field.slice(colon + 1).replace(/^ /u, "");
    if (key === "event") event = value;
    if (key === "data") {
      // Some OpenAI-compatible endpoints send adjacent complete JSON lines.
      // Never split an unfinished multiline JSON object.
      if (
        lineEvents &&
        data.length === 0 &&
        (value.trim() === "[DONE]" || completeObject(value))
      ) {
        const frame = { event, data: value };
        event = "";
        size = 0;
        return frame;
      }
      data.push(value);
    }
    return undefined;
  };
  return function* feed(chunk: string) {
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      const skip = skipLF && ch === "\n";
      skipLF = ch === "\r";
      if (skip) {
        start = i + 1;
        continue;
      }
      if (++size > MAX_FRAME)
        throw Error("Provider stream exceeds record limit");
      if (ch !== "\r" && ch !== "\n") continue;
      line += chunk.slice(start, i);
      start = i + 1;
      const frame = endLine();
      if (frame?.data.trim()) yield frame;
    }
    line += chunk.slice(start);
  };
};

export async function* providerEvents(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  lineEvents = false,
) {
  const reader = providerReader(body, signal);
  const decoder = new TextDecoder("utf8", { fatal: true });
  const feed = parser(lineEvents);
  try {
    while (true) {
      // eslint-disable-next-line no-await-in-loop -- Preserve event order and backpressure.
      const part = await reader.read();
      if (part.done) {
        yield* feed(decoder.decode() + "\n\n");
        return;
      }
      yield* feed(decoder.decode(part.value, { stream: true }));
    }
  } finally {
    reader.releaseLock();
  }
}

export function providerEventJson(data: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw Error("Invalid provider frame");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw Error("Invalid provider frame");
  return parsed as Record<string, unknown>;
}

type Protocol = "anthropic" | "openai" | "responses";
/** For transports feeding older provider adapters. Preserve terminal markers
 * and usage in wire order. Never fabricate completion on a disconnected stream. */
export function normalizeProviderSSE(
  response: Response,
  protocol: Protocol,
  signal?: AbortSignal,
) {
  if (
    !response.ok ||
    !response.body ||
    response.headers
      .get("content-type")
      ?.split(";")[0]
      ?.trim()
      .toLowerCase() !== "text/event-stream"
  )
    return response;
  const abort = new AbortController();
  const source = providerEvents(
    response.body,
    signal ? AbortSignal.any([signal, abort.signal]) : abort.signal,
    protocol === "openai",
  );
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>(
    {
      async cancel() {
        abort.abort();
        if (response.body && !response.body.locked)
          void response.body.cancel().catch(() => {});
        await source.return(undefined);
      },
      async pull(controller) {
        try {
          const part = await source.next();
          if (part.done) throw Error("Incomplete provider stream");
          const { data, event } = part.value;
          const sentinel = data.trim() === "[DONE]";
          const json = sentinel ? undefined : providerEventJson(data);
          const kind =
            event || (typeof json?.type === "string" ? json.type : "");
          if (/[\r\n]/u.test(kind)) throw Error("Invalid provider event");
          const terminal =
            protocol === "anthropic"
              ? kind === "message_stop"
              : protocol === "openai"
                ? sentinel
                : kind === "response.completed";
          if (sentinel && !terminal) throw Error("Incomplete provider stream");
          const prefix =
            kind && protocol !== "openai" ? "event: " + kind + "\n" : "";
          let wire =
            prefix +
            "data: " +
            (sentinel ? "[DONE]" : data.replaceAll("\n", " ")) +
            "\n\n";
          const block = json?.content_block;
          if (
            protocol === "anthropic" &&
            kind === "content_block_start" &&
            block &&
            typeof block === "object" &&
            "type" in block &&
            block.type === "text" &&
            "text" in block &&
            typeof block.text === "string" &&
            block.text
          ) {
            wire +=
              "event: content_block_delta\ndata: " +
              JSON.stringify({
                type: "content_block_delta",
                index: json?.index,
                delta: { type: "text_delta", text: block.text },
              }) +
              "\n\n";
          }
          controller.enqueue(encoder.encode(wire));
          if (terminal) {
            controller.close();
            await source.return(undefined);
          }
        } catch (error) {
          await source.return(undefined);
          throw error;
        }
      },
    },
    { highWaterMark: 0 },
  );
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(stream, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}
