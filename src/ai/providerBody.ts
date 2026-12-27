import { mediaBody } from "./mediaBody";
// Vendors often send one token an event, and an event is two or three lines: a
// 32,000-token answer passes 90,000. This only stops a flood of empty lines;
// the byte limit is what bounds an answer.
const MAX_STREAM_LINES = 1_048_576;

export async function providerText(
  response: Response,
  max = response.ok ? 16777216 : 65536,
) {
  return new TextDecoder("utf8", { fatal: true }).decode(
    await mediaBody(response, max),
  );
}
export async function providerJson<T>(response: Response): Promise<T> {
  try {
    return JSON.parse(await providerText(response)) as T;
  } catch {
    throw Error("Invalid or oversized provider reply");
  }
}
// Bound both the complete wire stream and the parser's pending record, including
// a sender that never terminates a line. Stop upstream on early consumer return.
export function providerReader(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
) {
  const raw = body.getReader();
  let bytes = 0,
    records = 0,
    line = 0;
  const cancel = () => {
    void raw.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });
  return {
    async read() {
      signal?.throwIfAborted();
      const part = await raw.read();
      signal?.throwIfAborted();
      if (!part.done) {
        bytes += part.value.length;
        if (bytes > 16777216) throw Error("Provider stream exceeds byte limit");
        for (const byte of part.value) {
          if (byte === 10) {
            line = 0;
            records++;
          } else line++;
          if (line > 4194304 || records > MAX_STREAM_LINES)
            throw Error("Provider stream exceeds record limit");
        }
      }
      return part;
    },
    cancel: () => raw.cancel(),
    releaseLock() {
      signal?.removeEventListener("abort", cancel);
      cancel();
      raw.releaseLock();
    },
  };
}
