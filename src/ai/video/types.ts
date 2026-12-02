/** One request for a video, the same for every provider. */
export type AIVideoRequest = {
  model: string;
  prompt: string;
  /** The first frame (image-to-video), as a URL or data URL. */
  startImage?: string;
  /** The last frame, for models that take one. */
  endImage?: string;
  durationSeconds?: number;
  aspectRatio?: string;
  /** Such as "720p" or "1080p". */
  resolution?: string;
  negativePrompt?: string;
  seed?: number;
  /** Model-specific fields sent as they are; they win over mapped ones. */
  providerOptions?: Record<string, unknown>;
  signal?: AbortSignal;
};

export type AIGeneratedVideo = {
  /** Where the provider hosts it (short-lived: copy it somewhere lasting). */
  url: string;
  mediaType: string;
  /** Base64 of the file, only when the provider was asked to download it. */
  data?: string;
};

export type AIVideoResult = {
  videos: AIGeneratedVideo[];
  model: string;
  usage: {
    /** Seconds of compute, for models priced by time. */
    computeSeconds?: number;
    /** Seconds of video made, for models priced by output length. */
    outputSeconds?: number;
  };
  /** The provider's id for the job, to look it up or report it. */
  jobId?: string;
};

export type AIVideoProvider = {
  name: string;
  generate: (request: AIVideoRequest) => Promise<AIVideoResult>;
};
