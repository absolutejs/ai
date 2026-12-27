import { providerText, providerReader } from "./providerBody";
import { spendStream } from "@absolutejs/billing/spend";
import { receipted } from "./providerReceipt";
import { delegates } from "./spend";
import { dispatch } from "./spend";
import type {
  AIChunk,
  AIProviderConfig,
  AIProviderStreamParams,
} from "../../types/ai";
import { ProviderError } from "./errors/providerError";

export type ProviderProxyStreamParams = Omit<
  AIProviderStreamParams,
  "onSpan" | "onUsage" | "signal"
>;

export type RemoteProviderConfig = {
  fetch?: typeof fetch;
  headers?: HeadersInit | (() => HeadersInit | Promise<HeadersInit>);
  url: string;
};

export type ProviderProxyResponseOptions = {
  headers?: HeadersInit;
  heartbeatMs?: number;
  onError?: (error: unknown) => void | Promise<void>;
  /** What the reader may be told about a failure, in the host's own words.
   *  Without it, or when it returns nothing, they get a fixed sentence. Never
   *  return a provider's text: it can echo the request or name your account. */
  publicMessage?: (error: unknown) => string | undefined;
  signal?: AbortSignal;
};

const DEFAULT_HEARTBEAT_MS = 5_000;
const encoder = new TextEncoder();

const wireParams = (
  params: AIProviderStreamParams,
): ProviderProxyStreamParams => ({
  ...(params.cacheSystemPrompt === undefined
    ? {}
    : { cacheSystemPrompt: params.cacheSystemPrompt }),
  ...(params.frequencyPenalty === undefined
    ? {}
    : { frequencyPenalty: params.frequencyPenalty }),
  ...(params.maxTokens === undefined ? {} : { maxTokens: params.maxTokens }),
  messages: params.messages,
  model: params.model,
  ...(params.parallelToolCalls === undefined
    ? {}
    : { parallelToolCalls: params.parallelToolCalls }),
  ...(params.presencePenalty === undefined
    ? {}
    : { presencePenalty: params.presencePenalty }),
  ...(params.promptCaching === undefined
    ? {}
    : { promptCaching: params.promptCaching }),
  ...(params.reasoning === undefined ? {} : { reasoning: params.reasoning }),
  ...(params.responseFormat === undefined
    ? {}
    : { responseFormat: params.responseFormat }),
  ...(params.seed === undefined ? {} : { seed: params.seed }),
  ...(params.stopSequences === undefined
    ? {}
    : { stopSequences: params.stopSequences }),
  ...(params.systemPrompt === undefined
    ? {}
    : { systemPrompt: params.systemPrompt }),
  ...(params.temperature === undefined
    ? {}
    : { temperature: params.temperature }),
  ...(params.toolChoice === undefined ? {} : { toolChoice: params.toolChoice }),
  ...(params.toolResultClearing === undefined
    ? {}
    : { toolResultClearing: params.toolResultClearing }),
  ...(params.tools === undefined ? {} : { tools: params.tools }),
  ...(params.topP === undefined ? {} : { topP: params.topP }),
});

export const parseProviderProxyParams = (
  value: unknown,
): ProviderProxyStreamParams | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  if (typeof input.model !== "string" || input.model.trim() === "") return null;
  if (!Array.isArray(input.messages)) return null;
  // Copy only transport-safe provider fields. Function-valued callbacks and
  // AbortSignal objects can never cross this boundary.
  return wireParams(input as AIProviderStreamParams);
};

const encodeEvent = (event: string, data: unknown) =>
  encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

const FAILED = "Remote provider stream failed";
const PUBLIC_MESSAGE_LENGTH = 500;
const errorPayload = (
  error: unknown,
  publicMessage?: ProviderProxyResponseOptions["publicMessage"],
) => {
  const said = publicMessage?.(error)?.slice(0, PUBLIC_MESSAGE_LENGTH);
  const providerError =
    error instanceof ProviderError
      ? error
      : ProviderError.from(error, "remote");
  return {
    message: said || FAILED,
    ...(said ? { public: true } : {}),
    provider: "remote",
    retryable: providerError.retryable,
    notSent: providerError.notSent,
    status: providerError.status,
    type: null,
  };
};

const streamResponseBody = (
  iterator: AsyncIterator<AIChunk>,
  heartbeatMs: number,
  onError?: (error: unknown) => void | Promise<void>,
  onCancel?: (reason: unknown) => void,
  publicMessage?: ProviderProxyResponseOptions["publicMessage"],
): ReadableStream<Uint8Array> => {
  let closed = false;

  const send = (
    controller: ReadableStreamDefaultController<Uint8Array>,
    value: Uint8Array,
  ) => {
    if (closed) return false;
    try {
      controller.enqueue(value);
      return true;
    } catch {
      closed = true;
      return false;
    }
  };

  return new ReadableStream<Uint8Array>({
    cancel(reason) {
      closed = true;
      onCancel?.(reason);
    },
    async start(controller) {
      try {
        for (;;) {
          const pending = iterator.next();
          let next: IteratorResult<AIChunk>;
          for (;;) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const heartbeat = new Promise<"heartbeat">((resolve) => {
              timer = setTimeout(() => resolve("heartbeat"), heartbeatMs);
            });
            const winner =
              heartbeatMs > 0
                ? await Promise.race([pending, heartbeat])
                : await pending;
            if (timer) clearTimeout(timer);
            if (winner === "heartbeat") {
              if (!send(controller, encoder.encode(": ping\n\n"))) return;
              continue;
            }
            next = winner;
            break;
          }
          if (closed || next.done) break;
          if (!send(controller, encodeEvent("chunk", next.value))) break;
        }
      } catch (error) {
        if (closed) return;
        await onError?.(error);
        send(
          controller,
          encodeEvent("error", errorPayload(error, publicMessage)),
        );
      } finally {
        await iterator.return?.();
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            // The consumer can cancel between the closed check and close().
          }
        }
      }
    },
  });
};

export const createProviderProxyResponse = async (
  provider: AIProviderConfig,
  value: unknown,
  options: ProviderProxyResponseOptions = {},
): Promise<Response> => {
  const params = parseProviderProxyParams(value);
  if (!params) {
    return Response.json(
      { error: "invalid provider stream request" },
      { status: 400 },
    );
  }
  const disconnectController = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, disconnectController.signal])
    : disconnectController.signal;
  const iterator = dispatch(provider, { ...params, signal })[
    Symbol.asyncIterator
  ]();
  return new Response(
    streamResponseBody(
      iterator,
      options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
      options.onError,
      (reason) => disconnectController.abort(reason),
      options.publicMessage,
    ),
    {
      headers: {
        "cache-control": "no-cache",
        "content-type": "text/event-stream; charset=utf-8",
        "x-accel-buffering": "no",
        ...Object.fromEntries(new Headers(options.headers)),
      },
    },
  );
};

/** What the host marked as its own words for the reader, in a refusal sent
 * before any answer began. Anything unmarked stays private. */
const publicRefusal = (body: string) => {
  try {
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== "object") return null;
    const { message, type, ...rest } = parsed as Record<string, unknown>;
    if (rest.public !== true || typeof message !== "string" || !message)
      return null;
    return {
      message: message.slice(0, PUBLIC_MESSAGE_LENGTH),
      type: typeof type === "string" ? type : null,
    };
  } catch {
    return null;
  }
};

const parseRemoteStream = async function* (
  response: Response,
  signal?: AbortSignal,
): AsyncGenerator<AIChunk> {
  if (!response.ok) {
    const body = await providerText(response);
    const refused = ProviderError.fromResponse("remote", response.status, body);
    const said = publicRefusal(body);
    if (!said) throw refused;
    throw new ProviderError({
      message: said.message,
      provider: "remote",
      retryable: refused.retryable,
      status: response.status,
      type: said.type,
    });
  }
  if (!response.body)
    throw new ProviderError({
      message: "Remote provider returned no response body",
      provider: "remote",
      retryable: true,
    });

  let completed = false;
  const reader = providerReader(response.body, signal);
  const decoder = new TextDecoder("utf8", { fatal: true });
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        if (frame.startsWith(":")) continue;
        const event = /^event:\s*(.+)$/m.exec(frame)?.[1];
        const data = frame
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (!data) continue;
        const parsed = JSON.parse(data) as
          | AIChunk
          | {
              message?: string;
              provider?: string;
              public?: boolean;
              retryable?: boolean;
              notSent?: boolean;
              status?: number | null;
              type?: string | null;
            };
        if (event === "error") {
          const said =
            "public" in parsed &&
            parsed.public === true &&
            typeof parsed.message === "string"
              ? parsed.message.slice(0, PUBLIC_MESSAGE_LENGTH)
              : null;
          throw new ProviderError({
            message: said || FAILED,
            provider: "remote",
            ...(said ? {} : { metadata: {} }),
            retryable:
              "retryable" in parsed && typeof parsed.retryable === "boolean"
                ? parsed.retryable
                : true,
            status:
              "status" in parsed &&
              (typeof parsed.status === "number" || parsed.status === null)
                ? parsed.status
                : null,
            type:
              "type" in parsed &&
              (typeof parsed.type === "string" || parsed.type === null)
                ? parsed.type
                : null,
          });
        }
        if (event === "chunk") {
          if (parsed.type === "done") completed = true;
          yield parsed as AIChunk;
          if (completed) return;
        }
      }
      if (done) throw Error("Incomplete remote stream");
    }
  } finally {
    reader.releaseLock();
  }
};

export const remoteProvider = (
  config: RemoteProviderConfig,
): AIProviderConfig =>
  delegates({
    stream: (params) =>
      spendStream(
        { kind: "text", route: "remote", input: params },
        () =>
          receipted(
            (async function* () {
              const headers =
                typeof config.headers === "function"
                  ? await config.headers()
                  : config.headers;
              const response = await (config.fetch ?? fetch)(config.url, {
                redirect: "error",
                body: JSON.stringify(wireParams(params)),
                headers: {
                  "content-type": "application/json",
                  ...Object.fromEntries(new Headers(headers)),
                },
                method: "POST",
                signal: params.signal,
              });
              yield* parseRemoteStream(response, params.signal);
            })(),
          ),
        (item) => item.type === "done",
      ),
  });
