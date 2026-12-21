import { spendCall } from "@absolutejs/billing/spend";
import { ProviderError } from "../errors/providerError";
import type { AIImageInput, AIImageMediaType, AIImageUsage } from "./types";

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const numberOr = (value: unknown, fallback = 0) =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

export const EMPTY_USAGE: AIImageUsage = {
  cachedInputTokens: 0,
  imageInputTokens: 0,
  outputImages: 0,
  outputTokens: 0,
  textInputTokens: 0,
};

export const addUsage = (
  left: AIImageUsage,
  right: AIImageUsage,
): AIImageUsage => ({
  cachedInputTokens: left.cachedInputTokens + right.cachedInputTokens,
  imageInputTokens: left.imageInputTokens + right.imageInputTokens,
  outputImages: left.outputImages + right.outputImages,
  outputTokens: left.outputTokens + right.outputTokens,
  textInputTokens: left.textInputTokens + right.textInputTokens,
  ...(left.computeSeconds !== undefined || right.computeSeconds !== undefined
    ? {
        computeSeconds:
          (left.computeSeconds ?? 0) + (right.computeSeconds ?? 0),
      }
    : {}),
});

/** An input image as bytes: fetched when it was given as a URL. */
export const inputBytes = async (
  provider: string,
  image: AIImageInput,
  fetchImpl: typeof globalThis.fetch,
  signal?: AbortSignal,
): Promise<{ data: string; mediaType: AIImageMediaType }> => {
  if ("data" in image) return image;
  if (image.url.startsWith("data:")) {
    const [head = "", data = ""] = image.url.split(",", 2);

    return { data, mediaType: mediaTypeOf(head.slice(5).split(";")[0]) };
  }
  let response: Response;
  try {
    response = await fetchImpl(image.url, { signal });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ProviderError({
      cause: error,
      message: `${provider} could not fetch the input image: ${error instanceof Error ? error.message : String(error)}`,
      provider,
      retryable: true,
    });
  }
  if (!response.ok)
    throw new ProviderError({
      message: `${provider} could not fetch the input image: ${response.status}`,
      provider,
      retryable: response.status >= 500 || response.status === 429,
      status: response.status,
    });

  return {
    data: Buffer.from(await response.arrayBuffer()).toString("base64"),
    mediaType: mediaTypeOf(response.headers.get("content-type")?.split(";")[0]),
  };
};

/** An input image as a URL a provider can read: its own, or a data URL. */
export const inputUrl = (image: AIImageInput) =>
  "url" in image ? image.url : `data:${image.mediaType};base64,${image.data}`;

const MEDIA_TYPES: Record<string, AIImageMediaType> = {
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
};

/** A media type from "png", "image/png" or similar; png when unknown. */
export const mediaTypeOf = (value: unknown): AIImageMediaType => {
  if (typeof value !== "string") return "image/png";
  const key = value.toLowerCase().replace(/^image\//, "");

  return MEDIA_TYPES[key] ?? "image/png";
};

/** Sends one JSON (or form) request and returns its parsed body, or throws
 *  a ProviderError the caller can classify. */
export const requestJson = async (
  provider: string,
  fetchImpl: typeof globalThis.fetch,
  url: string,
  init: RequestInit,
) => {
  return spendCall(
    { kind: "image", route: provider, input: { body: init.body } },
    async () => {
      let response: Response;
      try {
        response = await fetchImpl(url, { ...init, redirect: "error" });
      } catch (error) {
        if (init.signal?.aborted) throw error;
        throw new ProviderError({
          cause: error,
          message: `${provider} image request failed: ${error instanceof Error ? error.message : String(error)}`,
          provider,
          retryable: true,
        });
      }
      const body = await response.text();
      if (!response.ok)
        throw ProviderError.fromResponse(provider, response.status, body);
      try {
        const parsed: unknown = JSON.parse(body);
        if (isRecord(parsed)) return parsed;
      } catch {
        /* Reported below. */
      }
      throw new ProviderError({
        message: `${provider} image response was not JSON`,
        provider,
        retryable: false,
        status: response.status,
      });
    },
  );
};

/** A provider answered without an image: refused, or nothing to show. */
export const noImageError = (provider: string, reason: string) =>
  new ProviderError({
    message: `${provider} returned no image: ${reason}`,
    provider,
    retryable: false,
    type: "image_not_generated",
  });
