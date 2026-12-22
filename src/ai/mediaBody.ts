export async function mediaBody(response: Response, limit = 16 * 1024 * 1024) {
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader)
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.length;
        if (size > limit) throw Error("Media response exceeds limit");
        chunks.push(part.value);
      }
    } catch (error) {
      void reader.cancel().catch(() => {});
      throw error;
    }
  return Buffer.concat(chunks, size);
}
export function deadline(ms = 600000, signal?: AbortSignal) {
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 86400000)
    throw Error("Invalid media deadline");
  const timer = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timer]) : timer;
}
