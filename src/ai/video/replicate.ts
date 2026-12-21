import { recordVideoProvider } from "../mediaHealth";
import { ProviderError } from "../errors/providerError";
import { replicate, replicateOutputUrls } from "../replicate/client";
import type {
  ReplicateConfig,
  ReplicatePrediction,
  ReplicateRunOptions,
} from "../replicate/client";
import type { AIVideoProvider, AIVideoRequest } from "./types";

const PROVIDER = "replicate";

export type ReplicateVideoInputBuilder = (
  request: AIVideoRequest,
) => Record<string, unknown>;

export type ReplicateVideosConfig = ReplicateConfig & {
  /** Input builders by model ("owner/name"), for fields that differ. */
  inputs?: Record<string, ReplicateVideoInputBuilder>;
  /** Download each video into the result's `data`; off by default, since
   *  videos are large and most callers copy the URL to storage. */
  download?: boolean;
  /** Polling and timeout; video takes minutes, so 15 min default. */
  run?: Omit<ReplicateRunOptions, "signal">;
};

/**
 * Inputs for the video families in use: Kling (start_image, duration,
 * negative_prompt; it rejects unknown fields, so nothing else), Seedance
 * (image, last_frame_image, aspect_ratio, resolution); anything else gets
 * the prompt, its start image as `image` and the duration.
 */
export const replicateVideoInput: ReplicateVideoInputBuilder = (request) => {
  const model = request.model.toLowerCase();
  if (model.includes("kling"))
    return {
      prompt: request.prompt,
      ...(request.startImage ? { start_image: request.startImage } : {}),
      ...(request.durationSeconds ? { duration: request.durationSeconds } : {}),
      ...(request.negativePrompt
        ? { negative_prompt: request.negativePrompt }
        : {}),
    };
  if (model.includes("seedance"))
    return {
      prompt: request.prompt,
      ...(request.startImage ? { image: request.startImage } : {}),
      ...(request.endImage ? { last_frame_image: request.endImage } : {}),
      ...(request.durationSeconds ? { duration: request.durationSeconds } : {}),
      ...(request.aspectRatio ? { aspect_ratio: request.aspectRatio } : {}),
      ...(request.resolution ? { resolution: request.resolution } : {}),
      ...(request.seed === undefined ? {} : { seed: request.seed }),
    };

  return {
    prompt: request.prompt,
    ...(request.startImage ? { image: request.startImage } : {}),
    ...(request.durationSeconds ? { duration: request.durationSeconds } : {}),
    ...(request.aspectRatio ? { aspect_ratio: request.aspectRatio } : {}),
    ...(request.seed === undefined ? {} : { seed: request.seed }),
  };
};

type ReplicateVideoProvider = AIVideoProvider & {
  /** Waits for a prediction started earlier (a resumed job, say). */
  resume: (
    prediction: ReplicatePrediction,
    signal?: AbortSignal,
  ) => Promise<ReplicatePrediction>;
};

/** Video models hosted on Replicate (Kling, Seedance and others). */
export const replicateVideos = (
  config: ReplicateVideosConfig,
): AIVideoProvider & {
  /** Waits for a prediction started earlier (a resumed job, say). */
  resume: (
    prediction: ReplicatePrediction,
    signal?: AbortSignal,
  ) => Promise<ReplicatePrediction>;
} => {
  const client = replicate(config,"video");
  const runOptions = { timeoutMs: 900_000, ...config.run };

  const provider: ReplicateVideoProvider = {
    generate: async (request) => {
      const build = config.inputs?.[request.model] ?? replicateVideoInput;
      const prediction = await client.run(
        request.model,
        { ...build(request), ...request.providerOptions },
        { ...runOptions, signal: request.signal },
      );
      const urls = replicateOutputUrls(prediction.output);
      if (urls.length === 0)
        throw new ProviderError({
          message: `Replicate video prediction ${prediction.id} returned no video`,
          provider: PROVIDER,
          retryable: false,
          type: "video_not_generated",
        });
      const videos = await Promise.all(
        urls.map(async (url) => {
          if (!config.download) return { mediaType: "video/mp4", url };
          const file = await client.download(url, { signal: request.signal });

          return { data: file.data, mediaType: file.mediaType, url };
        }),
      );

      return {
        jobId: prediction.id,
        model: request.model,
        usage: {
          ...(prediction.predictSeconds === null
            ? {}
            : { computeSeconds: prediction.predictSeconds }),
          ...(request.durationSeconds
            ? { outputSeconds: request.durationSeconds * videos.length }
            : {}),
        },
        videos,
      };
    },
    name: PROVIDER,
    resume: (prediction, signal) =>
      client.wait(prediction, { ...runOptions, signal }),
  };

  return recordVideoProvider(provider);
};
