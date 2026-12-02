/** Image formats a provider accepts as input and returns as output. */
export type AIImageMediaType = "image/png" | "image/jpeg" | "image/webp";

/** An image sent to the model: a photo to edit, or a reference to follow.
 *  Either its bytes, or a URL the provider (or this package) can fetch. */
export type AIImageInput =
  | {
      /** Base64 of the file's bytes, without a data: prefix. */
      data: string;
      mediaType: AIImageMediaType;
    }
  | { url: string };

export type AIImageQuality = "low" | "medium" | "high" | "auto";

/**
 * One request for images, the same for every provider. With `images` it is
 * an edit (or a generation guided by references); without, a new image.
 * Options a provider cannot honor are left out of its request, not refused.
 */
export type AIImageRequest = {
  model: string;
  prompt: string;
  images?: AIImageInput[];
  /** Transparent where the image may change (OpenAI); ignored elsewhere. */
  mask?: AIImageInput;
  /** Pixel size such as "1536x1024", or "auto". */
  size?: string;
  /** Shape such as "16:9" (Gemini); mapped to a size for OpenAI. */
  aspectRatio?: string;
  quality?: AIImageQuality;
  background?: "transparent" | "opaque" | "auto";
  outputFormat?: "png" | "jpeg" | "webp";
  /** How many images to make; 1 when omitted. */
  count?: number;
  /** Repeatable output, where the model supports it. */
  seed?: number;
  /** Model-specific fields sent as they are (a Replicate model's
   *  safety_tolerance, guidance or steps, say). They win over mapped ones. */
  providerOptions?: Record<string, unknown>;
  signal?: AbortSignal;
};

/** Tokens the request used, split the way image models are priced. */
export type AIImageUsage = {
  textInputTokens: number;
  imageInputTokens: number;
  /** Input tokens served from the provider's cache (already counted above). */
  cachedInputTokens: number;
  outputTokens: number;
  /** Images returned, for models priced per image. */
  outputImages: number;
  /** Seconds of compute, for models priced by time (Replicate). */
  computeSeconds?: number;
};

export type AIGeneratedImage = {
  data: string;
  mediaType: AIImageMediaType;
  /** Where the provider hosts it, when it does (short-lived). */
  url?: string;
};

export type AIImageResult = {
  images: AIGeneratedImage[];
  model: string;
  /** The prompt the provider actually used, when it rewrote it. */
  revisedPrompt?: string;
  /** Text the model wrote beside its image (Gemini). */
  text?: string;
  usage: AIImageUsage;
};

/** A provider that makes and edits images. */
export type AIImageProvider = {
  name: string;
  generate: (request: AIImageRequest) => Promise<AIImageResult>;
};

export type AIImageProviderConfig = {
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
};
