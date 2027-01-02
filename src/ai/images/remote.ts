import { mediaBody, deadline } from "../mediaBody";
import { spendCall } from "@absolutejs/billing/spend";
import { recordImageProvider } from "../mediaHealth";
import { ProviderError } from "../errors/providerError";
import { remoteRefusal } from "../errors/remoteRefusal";
import { recordReceipt, recordRefusal } from "../providerReceipt";
import { isRecord } from "./shared";
import type {
  AIImageInput,
  AIImageMediaType,
  AIImageProvider,
  AIImageRequest,
  AIImageResult,
} from "./types";

export type RemoteImageProviderConfig = {
  url: string;
  headers?: HeadersInit | (() => HeadersInit | Promise<HeadersInit>);
  fetch?: typeof globalThis.fetch;
  /** Names the provider in errors; "remote" by default. */
  name?: string;
};

/** The request as it travels: everything but the abort signal. */
export type AIImageWireRequest = Omit<AIImageRequest, "signal">;

const wire = ({ signal: _signal, ...request }: AIImageRequest) => request;

/**
 * An image provider served by another process: the browser-facing app (or
 * a sandbox, such as Studio) holds no provider key, and the server it calls
 * runs the request with the real provider, meters it and answers with the
 * result. The server side is `parseImageRequest` plus any AIImageProvider.
 */
export const remoteImageProvider = (
  config: RemoteImageProviderConfig,
): AIImageProvider => {
  const name = config.name ?? "remote";

  const provider: AIImageProvider = {
    generate: async (request) =>
      spendCall({ kind: "image", route: name, input: request }, async () => {
        const headers =
          typeof config.headers === "function"
            ? await config.headers()
            : config.headers;
        let response: Response;
        try {
          response = await (config.fetch ?? globalThis.fetch)(config.url, {
            body: JSON.stringify(wire(request)),
            headers: {
              "content-type": "application/json",
              ...Object.fromEntries(new Headers(headers)),
            },
            redirect: "error",
            method: "POST",
            signal: deadline(120000, request.signal),
          });
        } catch (error) {
          if (request.signal?.aborted) throw error;
          throw new ProviderError({
            cause: error,
            message: `Image request failed: ${error instanceof Error ? error.message : String(error)}`,
            provider: name,
            retryable: true,
          });
        }
        const text = (await mediaBody(response)).toString();
        if (!response.ok) {
          const refused = remoteRefusal(name, response.status, text);
          recordRefusal(refused);
          throw refused;
        }
        const body: unknown = JSON.parse(text);
        if (!isRecord(body) || !Array.isArray(body.images))
          throw new ProviderError({
            message: "Image response was not an image result",
            provider: name,
            retryable: false,
          });

        const result = body as AIImageResult;
        if (isRecord(result.usage))
          recordReceipt({
            kind: "image",
            outcome: "fulfilled",
            usage: result.usage,
          });

        return result;
      }),
    name,
  };

  return recordImageProvider(provider);
};

export class AIImageRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AIImageRequestError";
  }
}

export type ParseImageRequestOptions = {
  /** Most images one request may carry; 16 by default. */
  maxImages?: number;
  /** Largest image, in decoded bytes; 25 MB by default. */
  maxImageBytes?: number;
  /** Longest prompt; 32,000 characters by default. */
  maxPromptLength?: number;
  /** Most images one request may ask for; 4 by default. */
  maxCount?: number;
  /** Accept images given by URL. Off by default: a server that fetches
   *  whatever URL it is handed can be pointed at its own network. */
  allowUrls?: boolean;
  /** Accept providerOptions; off by default for the same caution. */
  allowProviderOptions?: boolean;
};

const MEDIA_TYPES = new Set<AIImageMediaType>([
  "image/jpeg",
  "image/png",
  "image/webp",
]);
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

const optionalString = (
  body: Record<string, unknown>,
  key: string,
  pattern: RegExp,
) => {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !pattern.test(value))
    throw new AIImageRequestError(`${key} is not valid`);

  return value;
};

const oneOf = <T extends string>(
  body: Record<string, unknown>,
  key: string,
  values: readonly T[],
) => {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !values.includes(value as T))
    throw new AIImageRequestError(`${key} must be one of ${values.join(", ")}`);

  return value as T;
};

/**
 * Checks an image request arriving from an untrusted caller and returns it
 * typed, or throws AIImageRequestError saying what is wrong. Sizes, counts
 * and formats are bounded, and URLs are refused unless allowed.
 */
export const parseImageRequest = (
  body: unknown,
  options: ParseImageRequestOptions = {},
): AIImageWireRequest => {
  if (!isRecord(body)) throw new AIImageRequestError("Expected an object");
  const maxImages = options.maxImages ?? 16;
  const maxBytes = options.maxImageBytes ?? 25_000_000;
  const maxPrompt = options.maxPromptLength ?? 32_000;
  const { model, prompt } = body;
  if (typeof model !== "string" || !/^[\w./:@-]{1,128}$/.test(model))
    throw new AIImageRequestError("model is not valid");
  if (typeof prompt !== "string" || !prompt.trim() || prompt.length > maxPrompt)
    throw new AIImageRequestError(
      `prompt must be 1 to ${maxPrompt} characters`,
    );
  const image = (value: unknown, label: string): AIImageInput => {
    if (!isRecord(value))
      throw new AIImageRequestError(`${label} is not an image`);
    if (typeof value.url === "string") {
      if (!options.allowUrls)
        throw new AIImageRequestError(
          `${label}: send the image's bytes, not a URL`,
        );
      if (!/^https:\/\//.test(value.url) || value.url.length > 2048)
        throw new AIImageRequestError(`${label}: only https URLs`);

      return { url: value.url };
    }
    if (
      typeof value.data !== "string" ||
      typeof value.mediaType !== "string" ||
      !MEDIA_TYPES.has(value.mediaType as AIImageMediaType)
    )
      throw new AIImageRequestError(
        `${label} needs base64 data and a png, jpeg or webp media type`,
      );
    if (
      value.data.length > Math.ceil((maxBytes * 4) / 3) + 4 ||
      !BASE64.test(value.data)
    )
      throw new AIImageRequestError(`${label} is too large or not base64`);

    return { data: value.data, mediaType: value.mediaType as AIImageMediaType };
  };
  const images =
    body.images === undefined
      ? undefined
      : Array.isArray(body.images) && body.images.length <= maxImages
        ? body.images.map((value, index) => image(value, `images[${index}]`))
        : (() => {
            throw new AIImageRequestError(
              `images must be a list of up to ${maxImages}`,
            );
          })();
  const count = body.count;
  if (
    count !== undefined &&
    (typeof count !== "number" ||
      !Number.isInteger(count) ||
      count < 1 ||
      count > (options.maxCount ?? 4))
  )
    throw new AIImageRequestError(
      `count must be 1 to ${options.maxCount ?? 4}`,
    );
  const seed = body.seed;
  if (
    seed !== undefined &&
    (typeof seed !== "number" || !Number.isInteger(seed))
  )
    throw new AIImageRequestError("seed must be an integer");
  if (body.providerOptions !== undefined && !options.allowProviderOptions)
    throw new AIImageRequestError("providerOptions are not accepted here");
  if (body.providerOptions !== undefined && !isRecord(body.providerOptions))
    throw new AIImageRequestError("providerOptions must be an object");
  const size = optionalString(body, "size", /^(auto|\d{2,5}x\d{2,5})$/);
  const aspectRatio = optionalString(body, "aspectRatio", /^\d{1,2}:\d{1,2}$/);
  const quality = oneOf(body, "quality", [
    "low",
    "medium",
    "high",
    "auto",
  ] as const);
  const background = oneOf(body, "background", [
    "transparent",
    "opaque",
    "auto",
  ] as const);
  const outputFormat = oneOf(body, "outputFormat", [
    "png",
    "jpeg",
    "webp",
  ] as const);

  return {
    model,
    prompt,
    ...(images ? { images } : {}),
    ...(body.mask === undefined ? {} : { mask: image(body.mask, "mask") }),
    ...(size ? { size } : {}),
    ...(aspectRatio ? { aspectRatio } : {}),
    ...(quality ? { quality } : {}),
    ...(background ? { background } : {}),
    ...(outputFormat ? { outputFormat } : {}),
    ...(count === undefined ? {} : { count }),
    ...(seed === undefined ? {} : { seed }),
    ...(isRecord(body.providerOptions)
      ? { providerOptions: body.providerOptions }
      : {}),
  };
};
