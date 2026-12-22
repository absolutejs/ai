import { recordImageProvider } from "../mediaHealth";
import { replicate, replicateOutputUrls } from "../replicate/client";
import type { ReplicateConfig, ReplicateRunOptions } from "../replicate/client";
import { mediaTypeOf, noImageError } from "./shared";
import type { AIImageInput, AIImageProvider, AIImageRequest } from "./types";

const PROVIDER = "replicate";

/** Builds a model's input from the request; images arrive as URLs it reads. */
export type ReplicateImageInputBuilder = (
  request: AIImageRequest,
  files: { images: string[]; mask: string | null },
) => Record<string, unknown>;

export type ReplicateImagesConfig = ReplicateConfig & {
  /** Input builders by model ("owner/name"), for models whose fields
   *  differ from the families below. */
  inputs?: Record<string, ReplicateImageInputBuilder>;
  /** Polling and timeout for each prediction. */
  run?: Omit<ReplicateRunOptions, "signal">;
};

const shared = (request: AIImageRequest) => ({
  prompt: request.prompt,
  ...(request.aspectRatio ? { aspect_ratio: request.aspectRatio } : {}),
  ...(request.outputFormat ? { output_format: request.outputFormat } : {}),
  ...(request.seed === undefined ? {} : { seed: request.seed }),
});

/**
 * Inputs for the model families in use, by name: FLUX Kontext edits one
 * image (input_image), FLUX Fill repaints where a mask is white (image,
 * mask), FLUX 2 takes reference images (images); anything else gets a
 * prompt, the shape and its first image as `image`.
 */
export const replicateImageInput: ReplicateImageInputBuilder = (
  request,
  files,
) => {
  const model = request.model.toLowerCase();
  const [first] = files.images;
  if (model.includes("flux-kontext"))
    return { ...shared(request), ...(first ? { input_image: first } : {}) };
  if (model.includes("flux-fill"))
    return {
      ...shared(request),
      ...(first ? { image: first } : {}),
      ...(files.mask ? { mask: files.mask } : {}),
    };
  if (model.includes("flux-2"))
    return {
      ...shared(request),
      ...(files.images.length > 0 ? { images: files.images } : {}),
    };

  return {
    ...shared(request),
    ...(first ? { image: first } : {}),
    ...(request.count && request.count > 1
      ? { num_outputs: request.count }
      : {}),
  };
};

/**
 * Image models hosted on Replicate (FLUX and others) as an image provider.
 * Each request is one prediction, waited for and cancelled on abort; its
 * outputs are downloaded, and usage carries the image count and the
 * seconds it ran, which is how Replicate prices them.
 */
export const replicateImages = (
  config: ReplicateImagesConfig,
): AIImageProvider => {
  const client = replicate(config, "image");
  // A URL (or data URL) is read by Replicate itself; bytes are sent inline
  // or uploaded, by size.
  const file = async (image: AIImageInput, signal?: AbortSignal) =>
    "url" in image
      ? image.url
      : client.fileInput(image.data, image.mediaType, { signal });

  const provider: AIImageProvider = {
    generate: async (request) => {
      const images = await Promise.all(
        (request.images ?? []).map((image) => file(image, request.signal)),
      );
      const mask = request.mask
        ? await file(request.mask, request.signal)
        : null;
      const build = config.inputs?.[request.model] ?? replicateImageInput;
      const input = {
        ...build(request, { images, mask }),
        ...request.providerOptions,
      };
      const prediction = await client.run(request.model, input, {
        ...config.run,
        signal: request.signal,
      });
      try {
        const urls = replicateOutputUrls(prediction.output);
        if (urls.length === 0) throw noImageError(PROVIDER, "no output");
        const downloaded = await Promise.all(
          urls.map((url) => client.download(url, { signal: request.signal })),
        );

        return {
          images: downloaded.map((image, index) => ({
            data: image.data,
            mediaType: mediaTypeOf(image.mediaType),
            ...(urls[index]?.startsWith("http") ? { url: urls[index] } : {}),
          })),
          model: request.model,
          usage: {
            cachedInputTokens: 0,
            imageInputTokens: 0,
            outputImages: downloaded.length,
            outputTokens: 0,
            textInputTokens: 0,
            ...(prediction.predictSeconds === null
              ? {}
              : { computeSeconds: prediction.predictSeconds }),
          },
        };
      } catch {
        throw noImageError(
          PROVIDER,
          "retrieve existing prediction " + prediction.id,
        );
      }
    },
    name: PROVIDER,
  };

  return recordImageProvider(provider);
};
