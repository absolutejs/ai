import { recordImageProvider } from "../mediaHealth";
import { ProviderError } from "../errors/providerError";
import {
  inputBytes,
  inputUrl,
  isRecord,
  mediaTypeOf,
  noImageError,
  numberOr,
  requestJson,
} from "./shared";
import type {
  AIImageProvider,
  AIImageProviderConfig,
  AIImageRequest,
  AIImageResult,
  AIImageUsage,
} from "./types";

const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const PROVIDER = "openai";

/* OpenAI sizes come from a short list; an aspect ratio picks the nearest. */
const SIZE_FOR_ASPECT: Record<string, string> = {
  "1:1": "1024x1024",
  "2:3": "1024x1536",
  "3:2": "1536x1024",
  "3:4": "1024x1536",
  "4:3": "1536x1024",
  "9:16": "1024x1536",
  "16:9": "1536x1024",
};

const sizeOf = (request: AIImageRequest) =>
  request.size ??
  (request.aspectRatio ? SIZE_FOR_ASPECT[request.aspectRatio] : undefined);

/** The options every OpenAI image call shares, without undefined keys. */
const commonFields = (request: AIImageRequest) => {
  const size = sizeOf(request);

  return {
    model: request.model,
    n: request.count ?? 1,
    prompt: request.prompt,
    ...(size ? { size } : {}),
    ...(request.quality ? { quality: request.quality } : {}),
    ...(request.background ? { background: request.background } : {}),
    ...(request.outputFormat ? { output_format: request.outputFormat } : {}),
    ...request.providerOptions,
  };
};

export const openaiImageUsage = (
  usage: unknown,
  outputImages = 0,
): AIImageUsage => {
  if (!isRecord(usage))
    return {
      cachedInputTokens: 0,
      imageInputTokens: 0,
      outputImages,
      outputTokens: 0,
      textInputTokens: 0,
    };
  const details = isRecord(usage.input_tokens_details)
    ? usage.input_tokens_details
    : {};
  const input = numberOr(usage.input_tokens);
  const image = numberOr(details.image_tokens);
  // Without a breakdown every input token is billed as text.
  const text = numberOr(details.text_tokens, Math.max(0, input - image));

  return {
    cachedInputTokens: numberOr(details.cached_tokens),
    imageInputTokens: image,
    outputImages,
    outputTokens: numberOr(usage.output_tokens),
    textInputTokens: text,
  };
};

const usageOfBody = (body: Record<string, unknown>) =>
  openaiImageUsage(body.usage, Array.isArray(body.data) ? body.data.length : 0);

export const parseOpenAIImageResponse = (
  body: Record<string, unknown>,
  request: AIImageRequest,
): AIImageResult => {
  const data = Array.isArray(body.data) ? body.data : [];
  const images = data.flatMap((item) =>
    isRecord(item) && typeof item.b64_json === "string" && item.b64_json
      ? [
          {
            data: item.b64_json,
            mediaType: mediaTypeOf(
              item.media_type ?? body.output_format ?? request.outputFormat,
            ),
          },
        ]
      : [],
  );
  if (images.length === 0) throw noImageError(PROVIDER, "empty data");
  const [first] = data;
  const revisedPrompt =
    isRecord(first) && typeof first.revised_prompt === "string"
      ? first.revised_prompt
      : undefined;

  return {
    images,
    model: request.model,
    ...(revisedPrompt ? { revisedPrompt } : {}),
    usage: openaiImageUsage(body.usage, images.length),
  };
};

const fileOf = (image: { data: string; mediaType: string }, name: string) =>
  new File([Buffer.from(image.data, "base64")], name, {
    type: image.mediaType,
  });

/* Older edit endpoints take only multipart. A JSON body they don't
 * understand is refused with a 400 that names the content type or the
 * missing image field; the same edit is then sent as a form. */
const wantsMultipart = (error: unknown) =>
  error instanceof ProviderError &&
  (error.status === 400 || error.status === 415) &&
  /multipart|content[- ]type|form-data|image\[\]|'image'|"image"|required parameter/i.test(
    error.message,
  );

const editForm = async (
  request: AIImageRequest,
  fetchImpl: typeof globalThis.fetch,
) => {
  const form = new FormData();
  for (const [key, value] of Object.entries(commonFields(request)))
    form.append(key, String(value));
  const images = await Promise.all(
    (request.images ?? []).map((image) =>
      inputBytes(PROVIDER, image, fetchImpl, request.signal),
    ),
  );
  images.forEach((image, index) =>
    form.append("image[]", fileOf(image, `image-${index}.png`)),
  );
  if (request.mask)
    form.append(
      "mask",
      fileOf(
        await inputBytes(PROVIDER, request.mask, fetchImpl, request.signal),
        "mask.png",
      ),
    );

  return form;
};

/**
 * OpenAI's Images API: generations for a new image, edits when the request
 * carries images. Its usage is the image model's own tokens, split into
 * text and image input, which is how these models are priced.
 */
export const openaiImages = (
  config: AIImageProviderConfig,
): AIImageProvider => {
  const baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");
  const fetchImpl = config.fetch ?? globalThis.fetch;
  const authorization = { authorization: `Bearer ${config.apiKey}` };

  const provider: AIImageProvider = {
    generate: async (request) => {
      const editing = (request.images?.length ?? 0) > 0;
      if (!editing) {
        const body = await requestJson(
          PROVIDER,
          fetchImpl,
          `${baseUrl}/images/generations`,
          {
            body: JSON.stringify(commonFields(request)),
            headers: { ...authorization, "content-type": "application/json" },
            method: "POST",
            signal: request.signal,
          },
          usageOfBody,
        );

        return parseOpenAIImageResponse(body, request);
      }
      const url = `${baseUrl}/images/edits`;
      try {
        const init = {
          body: JSON.stringify({
            ...commonFields(request),
            images: (request.images ?? []).map((image) => ({
              image_url: inputUrl(image),
            })),
            ...(request.mask
              ? { mask: { image_url: inputUrl(request.mask) } }
              : {}),
          }),
          headers: { ...authorization, "content-type": "application/json" },
          method: "POST",
          signal: request.signal,
        };
        const body = await requestJson(
          PROVIDER,
          fetchImpl,
          url,
          init,
          usageOfBody,
        );

        return parseOpenAIImageResponse(body, request);
      } catch (error) {
        if (!wantsMultipart(error)) throw error;
        const form = {
          body: await editForm(request, fetchImpl),
          headers: authorization,
          method: "POST",
          signal: request.signal,
        };
        const body = await requestJson(
          PROVIDER,
          fetchImpl,
          url,
          form,
          usageOfBody,
        );

        return parseOpenAIImageResponse(body, request);
      }
    },
    name: PROVIDER,
  };

  return recordImageProvider(provider);
};
