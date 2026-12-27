import { recordImageProvider } from "../mediaHealth";
import {
  addUsage,
  EMPTY_USAGE,
  inputBytes,
  isRecord,
  mediaTypeOf,
  noImageError,
  numberOr,
  requestJson,
} from "./shared";
import type {
  AIGeneratedImage,
  AIImageProvider,
  AIImageProviderConfig,
  AIImageRequest,
  AIImageResult,
  AIImageUsage,
} from "./types";

const DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const PROVIDER = "google";

/* Gemini takes a shape, not pixels; a requested size picks its shape. */
const aspectOfSize = (size: string | undefined) => {
  const match = size?.match(/^(\d+)x(\d+)$/);
  if (!match) return undefined;
  const width = Number(match[1]);
  const height = Number(match[2]);
  const ratio = width / height;
  const shapes: Array<[string, number]> = [
    ["1:1", 1],
    ["3:2", 1.5],
    ["2:3", 2 / 3],
    ["4:3", 4 / 3],
    ["3:4", 3 / 4],
    ["16:9", 16 / 9],
    ["9:16", 9 / 16],
  ];

  return shapes.reduce((best, shape) =>
    Math.abs(shape[1] - ratio) < Math.abs(best[1] - ratio) ? shape : best,
  )[0];
};

export const geminiImageRequestBody = (
  request: AIImageRequest,
  images: Array<{ data: string; mediaType: string }>,
) => {
  const aspectRatio = request.aspectRatio ?? aspectOfSize(request.size);

  return {
    contents: [
      {
        parts: [
          { text: request.prompt },
          ...images.map((image) => ({
            inlineData: { data: image.data, mimeType: image.mediaType },
          })),
        ],
        role: "user",
      },
    ],
    generationConfig: {
      ...(aspectRatio ? { imageConfig: { aspectRatio } } : {}),
      responseModalities: ["TEXT", "IMAGE"],
      ...(request.seed === undefined ? {} : { seed: request.seed }),
      ...request.providerOptions,
    },
  };
};

const tokensByModality = (details: unknown) => {
  const totals = { IMAGE: 0, TEXT: 0 };
  if (!Array.isArray(details)) return totals;
  for (const entry of details) {
    if (!isRecord(entry)) continue;
    if (entry.modality === "IMAGE") totals.IMAGE += numberOr(entry.tokenCount);
    else totals.TEXT += numberOr(entry.tokenCount);
  }

  return totals;
};

export const geminiImageUsage = (
  metadata: unknown,
  outputImages = 0,
): AIImageUsage => {
  if (!isRecord(metadata)) return { ...EMPTY_USAGE, outputImages };
  const prompt = numberOr(metadata.promptTokenCount);
  const split = tokensByModality(metadata.promptTokensDetails);
  const hasSplit = split.IMAGE + split.TEXT > 0;

  return {
    cachedInputTokens: numberOr(metadata.cachedContentTokenCount),
    imageInputTokens: hasSplit ? split.IMAGE : 0,
    outputImages,
    // Thinking is billed as output, like the image itself.
    outputTokens:
      numberOr(metadata.candidatesTokenCount) +
      numberOr(metadata.thoughtsTokenCount),
    textInputTokens: hasSplit ? split.TEXT : prompt,
  };
};

export const parseGeminiImageResponse = (
  body: Record<string, unknown>,
  request: AIImageRequest,
): AIImageResult => {
  const candidates = Array.isArray(body.candidates) ? body.candidates : [];
  const images: AIGeneratedImage[] = [];
  const text: string[] = [];
  let finishReason: string | undefined;
  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue;
    if (typeof candidate.finishReason === "string")
      finishReason ??= candidate.finishReason;
    const content = isRecord(candidate.content) ? candidate.content : {};
    const parts = Array.isArray(content.parts) ? content.parts : [];
    for (const part of parts) {
      // A thinking model's draft images are not the answer.
      if (!isRecord(part) || part.thought === true) continue;
      const inline = isRecord(part.inlineData) ? part.inlineData : null;
      if (inline && typeof inline.data === "string" && inline.data)
        images.push({
          data: inline.data,
          mediaType: mediaTypeOf(inline.mimeType),
        });
      else if (typeof part.text === "string" && part.text.trim())
        text.push(part.text.trim());
    }
  }
  if (images.length === 0) {
    const feedback = isRecord(body.promptFeedback) ? body.promptFeedback : {};
    const blocked =
      typeof feedback.blockReason === "string" ? feedback.blockReason : null;
    const said = text.join(" ").slice(0, 300);
    throw noImageError(
      PROVIDER,
      [blocked ?? finishReason ?? "no image part", said]
        .filter(Boolean)
        .join(": "),
    );
  }

  return {
    images,
    model: request.model,
    ...(text.length > 0 ? { text: text.join("\n") } : {}),
    usage: geminiImageUsage(body.usageMetadata, images.length),
  };
};

/**
 * Gemini's image models through generateContent: the prompt and any images
 * in one turn, the image back as inline data. One image per call, so a
 * request for several makes several calls and adds their usage.
 */
export const geminiImages = (
  config: AIImageProviderConfig,
): AIImageProvider => {
  const baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");
  const fetchImpl = config.fetch ?? globalThis.fetch;
  const once = async (
    request: AIImageRequest,
    images: Array<{ data: string; mediaType: string }>,
  ) =>
    parseGeminiImageResponse(
      await requestJson(
        PROVIDER,
        fetchImpl,
        `${baseUrl}/models/${encodeURIComponent(request.model)}:generateContent`,
        {
          body: JSON.stringify(geminiImageRequestBody(request, images)),
          headers: {
            "content-type": "application/json",
            "x-goog-api-key": config.apiKey,
          },
          method: "POST",
          signal: request.signal,
        },
        // One image a request; a draft or a refusal is still billed.
        (body) => geminiImageUsage(body.usageMetadata, 1),
      ),
      request,
    );

  const provider: AIImageProvider = {
    generate: async (request) => {
      const count = Math.max(1, request.count ?? 1);
      if (!Number.isSafeInteger(count) || count > 4)
        throw Error("Image count exceeds limit");
      const images = await Promise.all(
        (request.images ?? []).map((image) =>
          inputBytes(PROVIDER, image, fetchImpl, request.signal),
        ),
      );
      const results = await Promise.all(
        Array.from({ length: count }, () => once(request, images)),
      );

      return results.reduce((all, result) => ({
        ...all,
        images: [...all.images, ...result.images],
        usage: addUsage(all.usage, result.usage),
      }));
    },
    name: PROVIDER,
  };

  return recordImageProvider(provider);
};
