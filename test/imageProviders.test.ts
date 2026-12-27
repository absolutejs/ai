import { describe, expect, test } from "bun:test";
import { ProviderError } from "../src/ai/errors/providerError";
import {
  AIImageRequestError,
  createImageProvider,
  geminiImages,
  openaiImages,
  parseImageRequest,
  remoteImageProvider,
  replicateImages,
  withImageResilience,
} from "../src/ai/images";
import { replicateVideos } from "../src/ai/video";

type Seen = { url: string; init: RequestInit; body: unknown };

const PNG = Buffer.from("png-bytes").toString("base64");

/** A fetch that records each request and answers from `respond`. */
const fakeFetch = (
  respond: (seen: Seen, index: number) => Response | Promise<Response>,
) => {
  const seen: Seen[] = [];
  const impl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const body =
      typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    const entry = { body, init, url };
    seen.push(entry);

    return respond(entry, seen.length - 1);
  }) as typeof fetch;

  return { impl, seen };
};

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    headers: { "content-type": "application/json" },
    status,
  });

describe("openaiImages", () => {
  test("a new image goes to generations and reports its token split", async () => {
    const { impl, seen } = fakeFetch(() =>
      json({
        data: [{ b64_json: PNG, revised_prompt: "a red apron" }],
        usage: {
          input_tokens: 40,
          input_tokens_details: { image_tokens: 0, text_tokens: 40 },
          output_tokens: 1056,
        },
      }),
    );
    const result = await openaiImages({ apiKey: "k", fetch: impl }).generate({
      aspectRatio: "3:2",
      model: "gpt-image-2.6-flare",
      prompt: "an apron",
      quality: "low",
    });

    expect(seen[0]?.url).toBe("https://api.openai.com/v1/images/generations");
    expect(seen[0]?.body).toEqual({
      model: "gpt-image-2.6-flare",
      n: 1,
      prompt: "an apron",
      quality: "low",
      size: "1536x1024",
    });
    expect(result.images).toEqual([{ data: PNG, mediaType: "image/png" }]);
    expect(result.revisedPrompt).toBe("a red apron");
    expect(result.usage).toEqual({
      cachedInputTokens: 0,
      imageInputTokens: 0,
      outputImages: 1,
      outputTokens: 1056,
      textInputTokens: 40,
    });
  });

  test("an edit sends the photo as JSON and bills image input apart", async () => {
    const { impl, seen } = fakeFetch(() =>
      json({
        data: [{ b64_json: PNG }],
        output_format: "webp",
        usage: {
          input_tokens: 1300,
          input_tokens_details: { image_tokens: 1240, text_tokens: 60 },
          output_tokens: 1056,
        },
      }),
    );
    const result = await openaiImages({ apiKey: "k", fetch: impl }).generate({
      images: [{ data: PNG, mediaType: "image/jpeg" }],
      model: "gpt-image-2.6-sunburst",
      prompt: "move the couple right",
    });

    expect(seen[0]?.url).toBe("https://api.openai.com/v1/images/edits");
    expect(seen[0]?.body).toMatchObject({
      images: [{ image_url: `data:image/jpeg;base64,${PNG}` }],
    });
    expect(result.images[0]?.mediaType).toBe("image/webp");
    expect(result.usage.imageInputTokens).toBe(1240);
    expect(result.usage.textInputTokens).toBe(60);
  });

  test("an endpoint that only takes forms gets the same edit as multipart", async () => {
    const { impl, seen } = fakeFetch((_, index) =>
      index === 0
        ? json(
            {
              error: {
                message: "Invalid content type. Expected multipart/form-data.",
              },
            },
            400,
          )
        : json({
            data: [{ b64_json: PNG }],
            usage: { input_tokens: 5, output_tokens: 7 },
          }),
    );
    const result = await openaiImages({ apiKey: "k", fetch: impl }).generate({
      images: [{ data: PNG, mediaType: "image/png" }],
      mask: { data: PNG, mediaType: "image/png" },
      model: "gpt-image-2",
      prompt: "fill",
    });
    const form = seen[1]?.init.body;

    expect(form).toBeInstanceOf(FormData);
    expect((form as FormData).getAll("image[]")).toHaveLength(1);
    expect((form as FormData).get("mask")).toBeInstanceOf(File);
    expect((form as FormData).get("prompt")).toBe("fill");
    // No breakdown: every input token is text.
    expect(result.usage.textInputTokens).toBe(5);
  });

  test("a moderation refusal is not retried and keeps its code", async () => {
    const { impl, seen } = fakeFetch(() =>
      json(
        { error: { code: "moderation_blocked", message: "Request blocked" } },
        400,
      ),
    );
    const provider = withImageResilience(
      openaiImages({ apiKey: "k", fetch: impl }),
      {
        baseDelayMs: 1,
      },
    );
    const failure = await provider
      .generate({ model: "gpt-image-2", prompt: "x" })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ProviderError);
    expect((failure as ProviderError).type).toBe("moderation_blocked");
    expect(seen).toHaveLength(1);
  });
});

describe("geminiImages", () => {
  const answer = (parts: unknown[], usageMetadata: unknown = {}) =>
    json({
      candidates: [{ content: { parts }, finishReason: "STOP" }],
      usageMetadata,
    });

  test("prompt and photos go in one turn; the image comes back inline", async () => {
    const { impl, seen } = fakeFetch(() =>
      answer(
        [
          { text: "Here it is" },
          {
            inlineData: { data: "draft", mimeType: "image/png" },
            thought: true,
          },
          { inlineData: { data: PNG, mimeType: "image/png" } },
        ],
        {
          candidatesTokenCount: 1290,
          promptTokenCount: 600,
          promptTokensDetails: [
            { modality: "TEXT", tokenCount: 40 },
            { modality: "IMAGE", tokenCount: 560 },
          ],
          thoughtsTokenCount: 10,
        },
      ),
    );
    const result = await geminiImages({ apiKey: "g", fetch: impl }).generate({
      images: [{ data: PNG, mediaType: "image/jpeg" }],
      model: "gemini-nano-banana-2.1",
      prompt: "write Mary on the apron",
      size: "1600x900",
    });

    expect(seen[0]?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-nano-banana-2.1:generateContent",
    );
    expect(new Headers(seen[0]?.init.headers).get("x-goog-api-key")).toBe("g");
    expect(seen[0]?.body).toEqual({
      contents: [
        {
          parts: [
            { text: "write Mary on the apron" },
            { inlineData: { data: PNG, mimeType: "image/jpeg" } },
          ],
          role: "user",
        },
      ],
      generationConfig: {
        imageConfig: { aspectRatio: "16:9" },
        responseModalities: ["TEXT", "IMAGE"],
      },
    });
    // The thinking draft is not the answer.
    expect(result.images).toEqual([{ data: PNG, mediaType: "image/png" }]);
    expect(result.text).toBe("Here it is");
    expect(result.usage).toEqual({
      cachedInputTokens: 0,
      imageInputTokens: 560,
      outputImages: 1,
      outputTokens: 1300,
      textInputTokens: 40,
    });
  });

  test("remote images cannot make the host fetch arbitrary URLs", async () => {
    const { impl, seen } = fakeFetch(() => {
      throw Error();
    });
    await expect(
      geminiImages({ apiKey: "g", fetch: impl }).generate({
        images: [{ url: "https://cdn.example/a" }],
        model: "gemini-nano-banana-2.1",
        prompt: "x",
      }),
    ).rejects.toThrow();
    expect(seen).toHaveLength(0);
  });
  test("a refusal says why, and is not retried", async () => {
    const { impl, seen } = fakeFetch(() =>
      json({
        candidates: [
          {
            content: { parts: [{ text: "I can't edit that photo." }] },
            finishReason: "IMAGE_SAFETY",
          },
        ],
      }),
    );
    const failure = await withImageResilience(
      geminiImages({ apiKey: "g", fetch: impl }),
      {
        baseDelayMs: 1,
      },
    )
      .generate({ model: "m", prompt: "x" })
      .catch((error: unknown) => error);

    expect((failure as ProviderError).type).toBe("image_not_generated");
    expect((failure as Error).message).toContain(
      "IMAGE_SAFETY: I can't edit that photo.",
    );
    expect(seen).toHaveLength(1);
  });

  test("several images are several calls with their usage added", async () => {
    const { impl, seen } = fakeFetch(() =>
      answer([{ inlineData: { data: PNG, mimeType: "image/png" } }], {
        candidatesTokenCount: 100,
        promptTokenCount: 10,
      }),
    );
    const result = await geminiImages({ apiKey: "g", fetch: impl }).generate({
      count: 3,
      model: "m",
      prompt: "x",
    });

    expect(seen).toHaveLength(3);
    expect(result.images).toHaveLength(3);
    expect(result.usage.outputTokens).toBe(300);
    expect(result.usage.outputImages).toBe(3);
  });
});

describe("withImageResilience", () => {
  test("a rate limit is retried, then succeeds", async () => {
    const { impl, seen } = fakeFetch((_, index) =>
      index === 0
        ? json({ error: { message: "slow down" } }, 429)
        : json({
            data: [{ b64_json: PNG }],
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
    );
    const result = await withImageResilience(
      openaiImages({ apiKey: "k", fetch: impl }),
      {
        baseDelayMs: 1,
      },
    ).generate({ model: "gpt-image-2", prompt: "x" });

    expect(seen).toHaveLength(2);
    expect(result.images).toHaveLength(1);
  });

  test("an attempt that hangs times out and is retried", async () => {
    let calls = 0;
    const hanging = {
      generate: async (request: { signal?: AbortSignal }) => {
        calls += 1;
        if (calls === 1)
          await new Promise((_, reject) =>
            request.signal?.addEventListener("abort", () =>
              reject(request.signal?.reason),
            ),
          );

        return {
          images: [{ data: PNG, mediaType: "image/png" as const }],
          model: "m",
          usage: {
            cachedInputTokens: 0,
            imageInputTokens: 0,
            outputImages: 1,
            outputTokens: 0,
            textInputTokens: 0,
          },
        };
      },
      name: "slow",
    };
    const result = await withImageResilience(hanging, {
      attemptTimeoutMs: 20,
      baseDelayMs: 1,
    }).generate({ model: "m", prompt: "x" });

    expect(calls).toBe(2);
    expect(result.images).toHaveLength(1);
  });

  test("the caller's abort is never retried", async () => {
    const controller = new AbortController();
    const { impl, seen } = fakeFetch(() => {
      controller.abort();
      throw new DOMException("aborted", "AbortError");
    });
    const failure = await withImageResilience(
      openaiImages({ apiKey: "k", fetch: impl }),
      {
        baseDelayMs: 1,
      },
    )
      .generate({ model: "m", prompt: "x", signal: controller.signal })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(DOMException);
    expect(seen).toHaveLength(1);
  });
});

describe("replicateImages", () => {
  const prediction = (status: string, extra: Record<string, unknown> = {}) => ({
    id: "p1",
    status,
    ...extra,
  });

  test("FLUX Kontext gets input_image, is polled to the end and downloaded", async () => {
    const { impl, seen } = fakeFetch((entry) => {
      if (
        entry.url.endsWith(
          "/models/black-forest-labs/flux-kontext-pro/predictions",
        )
      )
        return json(prediction("starting"));
      if (
        entry.url.endsWith("/predictions/p1") &&
        seen.filter((s) => s.url.endsWith("/predictions/p1")).length === 1
      )
        return json(prediction("processing"));
      if (entry.url.endsWith("/predictions/p1"))
        return json(
          prediction("succeeded", {
            metrics: { predict_time: 4.2 },
            output: "https://replicate.delivery/out.png",
          }),
        );

      return new Response(Buffer.from("png-bytes"), {
        headers: { "content-type": "image/png" },
      });
    });
    const result = await replicateImages({
      apiToken: "r",
      fetch: impl,
      run: { pollIntervalMs: 1 },
    }).generate({
      aspectRatio: "1:1",
      images: [{ url: "https://cdn.example/logo.png" }],
      model: "black-forest-labs/flux-kontext-pro",
      prompt: "holiday hat",
      providerOptions: { safety_tolerance: 2 },
      seed: 7,
    });

    expect(seen[0]?.body).toEqual({
      input: {
        aspect_ratio: "1:1",
        input_image: "https://cdn.example/logo.png",
        prompt: "holiday hat",
        safety_tolerance: 2,
        seed: 7,
      },
    });
    expect(new Headers(seen[0]?.init.headers).get("authorization")).toBe(
      "Bearer r",
    );
    expect(result.images).toEqual([
      {
        data: PNG,
        mediaType: "image/png",
        url: "https://replicate.delivery/out.png",
      },
    ]);
    expect(result.usage.computeSeconds).toBe(4.2);
    expect(result.usage.outputImages).toBe(1);
  });

  test("FLUX Fill gets image and mask; FLUX 2 gets its references as images", async () => {
    const inputs: unknown[] = [];
    const { impl } = fakeFetch((entry) => {
      if (entry.url.includes("/models/")) {
        inputs.push(entry.body);

        return json(
          prediction("succeeded", { output: ["data:image/png;base64," + PNG] }),
        );
      }

      return json({});
    });
    const provider = replicateImages({ apiToken: "r", fetch: impl });
    const image = { data: PNG, mediaType: "image/png" as const };
    await provider.generate({
      images: [image],
      mask: image,
      model: "black-forest-labs/flux-fill-pro",
      prompt: "p",
    });
    await provider.generate({
      images: [image, image],
      model: "black-forest-labs/flux-2-klein-4b",
      prompt: "p",
    });

    expect(inputs[0]).toEqual({
      input: {
        image: `data:image/png;base64,${PNG}`,
        mask: `data:image/png;base64,${PNG}`,
        prompt: "p",
      },
    });
    expect(inputs[1]).toEqual({
      input: {
        images: [
          `data:image/png;base64,${PNG}`,
          `data:image/png;base64,${PNG}`,
        ],
        prompt: "p",
      },
    });
  });

  test("a community model runs by its latest version, found once", async () => {
    const { impl, seen } = fakeFetch((entry) => {
      if (entry.url.endsWith("/models/nightmareai/real-esrgan/predictions"))
        return json({ detail: "not found" }, 404);
      if (entry.url.endsWith("/models/nightmareai/real-esrgan"))
        return json({ latest_version: { id: "v42" } });
      if (entry.url.endsWith("/predictions"))
        return json(
          prediction("succeeded", { output: "data:image/png;base64," + PNG }),
        );

      return json({});
    });
    const provider = replicateImages({
      apiToken: "r",
      fetch: impl,
      inputs: {
        "nightmareai/real-esrgan": (_, files) => ({
          image: files.images[0],
          scale: 2,
        }),
      },
    });
    const request = {
      images: [{ url: "https://cdn.example/logo.png" }],
      model: "nightmareai/real-esrgan",
      prompt: "upscale",
    };
    await provider.generate(request);
    await provider.generate(request);
    const runs = seen.filter((entry) => entry.url.endsWith("/v1/predictions"));

    expect(runs.map((entry) => entry.body)).toEqual([
      {
        input: { image: "https://cdn.example/logo.png", scale: 2 },
        version: "v42",
      },
      {
        input: { image: "https://cdn.example/logo.png", scale: 2 },
        version: "v42",
      },
    ]);
    expect(
      seen.filter((entry) =>
        entry.url.endsWith("/models/nightmareai/real-esrgan"),
      ),
    ).toHaveLength(1);
  });

  test("a failed prediction says so; a caller that gives up cancels it", async () => {
    const failed = fakeFetch(() =>
      json(prediction("failed", { error: "NSFW content detected" })),
    );
    const failure = await replicateImages({ apiToken: "r", fetch: failed.impl })
      .generate({ model: "a/b", prompt: "x" })
      .catch((error: unknown) => error);
    expect((failure as ProviderError).message).toContain(
      "failed: Provider failure",
    );

    const controller = new AbortController();
    const running = fakeFetch((entry) => {
      if (entry.url.endsWith("/cancel")) return json(prediction("canceled"));
      setTimeout(() => controller.abort(), 0);

      return json(prediction("processing"));
    });
    await replicateImages({
      apiToken: "r",
      fetch: running.impl,
      run: { pollIntervalMs: 50 },
    })
      .generate({ model: "a/b", prompt: "x", signal: controller.signal })
      .catch(() => undefined);
    expect(
      running.seen.some((entry) =>
        entry.url.endsWith("/predictions/p1/cancel"),
      ),
    ).toBe(true);
  });
});

describe("replicateVideos", () => {
  test("Kling gets only the fields it accepts", async () => {
    const { impl, seen } = fakeFetch(() =>
      json({
        id: "v1",
        metrics: { predict_time: 80 },
        output: "https://replicate.delivery/v.mp4",
        status: "succeeded",
      }),
    );
    const result = await replicateVideos({
      apiToken: "r",
      fetch: impl,
    }).generate({
      aspectRatio: "16:9",
      durationSeconds: 5,
      model: "kwaivgi/kling-v2.5-turbo-pro",
      negativePrompt: "blur",
      prompt: "logo turns",
      startImage: "https://cdn.example/logo.png",
    });

    expect(seen[0]?.body).toEqual({
      input: {
        duration: 5,
        negative_prompt: "blur",
        prompt: "logo turns",
        start_image: "https://cdn.example/logo.png",
      },
    });
    expect(result).toEqual({
      jobId: "v1",
      model: "kwaivgi/kling-v2.5-turbo-pro",
      usage: { computeSeconds: 80 },
      videos: [
        { mediaType: "video/mp4", url: "https://replicate.delivery/v.mp4" },
      ],
    });
  });
});

describe("remote image provider and parseImageRequest", () => {
  test("a request travels without its signal and the result comes back", async () => {
    const { impl, seen } = fakeFetch(() =>
      json({
        images: [{ data: PNG, mediaType: "image/png" }],
        model: "m",
        usage: {},
      }),
    );
    const provider = remoteImageProvider({
      fetch: impl,
      headers: () => ({ authorization: "Bearer studio" }),
      url: "https://control/api/ai/image/openai",
    });
    const result = await provider.generate({
      model: "m",
      prompt: "x",
      signal: new AbortController().signal,
    });

    expect(seen[0]?.body).toEqual({ model: "m", prompt: "x" });
    expect(new Headers(seen[0]?.init.headers).get("authorization")).toBe(
      "Bearer studio",
    );
    expect(result.images).toHaveLength(1);
  });

  test("the server's refusal reaches the caller with its status", async () => {
    const { impl } = fakeFetch(() =>
      json({ error: "AI credits exhausted" }, 402),
    );
    const failure = await remoteImageProvider({
      fetch: impl,
      url: "https://control/x",
    })
      .generate({ model: "m", prompt: "x" })
      .catch((error: unknown) => error);

    expect((failure as ProviderError).status).toBe(402);
    expect((failure as ProviderError).billingUnavailable).toBe(true);
  });

  test("a refusal the host marked public arrives in its words", async () => {
    const refusal = {
      message: "The image model would not make this image.",
      public: true,
      type: "refused",
    };
    const { impl } = fakeFetch(() => json(refusal, 402));
    const failure = await remoteImageProvider({
      fetch: impl,
      url: "https://control/x",
    })
      .generate({ model: "m", prompt: "x" })
      .catch((error: unknown) => error);

    expect(failure).toMatchObject({
      billingUnavailable: true,
      message: refusal.message,
      status: 402,
      type: "refused",
    });
  });

  test("an untrusted request is bounded and URLs are refused unless allowed", () => {
    const ok = parseImageRequest({
      aspectRatio: "16:9",
      images: [{ data: PNG, mediaType: "image/png" }],
      model: "gpt-image-2.6-flare",
      prompt: "x",
      quality: "low",
    });
    expect(ok).toEqual({
      aspectRatio: "16:9",
      images: [{ data: PNG, mediaType: "image/png" }],
      model: "gpt-image-2.6-flare",
      prompt: "x",
      quality: "low",
    });
    const refused =
      (body: unknown, options = {}) =>
      () =>
        parseImageRequest(body, options);
    expect(
      refused({
        images: [{ url: "http://169.254.169.254/" }],
        model: "m",
        prompt: "x",
      }),
    ).toThrow(AIImageRequestError);
    expect(
      refused(
        {
          images: [{ url: "http://169.254.169.254/" }],
          model: "m",
          prompt: "x",
        },
        { allowUrls: true },
      ),
    ).toThrow("only https URLs");
    expect(refused({ model: "m", prompt: "" })).toThrow("prompt");
    expect(
      refused({
        images: [{ data: PNG, mediaType: "image/gif" }],
        model: "m",
        prompt: "x",
      }),
    ).toThrow("media type");
    expect(refused({ count: 9, model: "m", prompt: "x" })).toThrow("count");
    expect(
      refused({ model: "m", prompt: "x", providerOptions: { a: 1 } }),
    ).toThrow("providerOptions");
    expect(refused({ model: "m; rm", prompt: "x" })).toThrow("model");
  });

  test("createImageProvider picks the provider by id", () => {
    expect(createImageProvider("openai", { apiKey: "k" }).name).toBe("openai");
    expect(createImageProvider("google", { apiKey: "k" }).name).toBe("google");
    expect(createImageProvider("replicate", { apiKey: "k" }).name).toBe(
      "replicate",
    );
  });
});

import { replicate as predictionClient } from "../src/ai/replicate/client";
test("a failed download cannot regenerate an image", async () => {
  const { impl, seen } = fakeFetch((_, i) =>
    i === 0
      ? json({
          id: "once",
          status: "succeeded",
          output: "https://replicate.delivery/a",
        })
      : new Response("", { status: 503 }),
  );
  await expect(
    withImageResilience(replicateImages({ apiToken: "test", fetch: impl }), {
      baseDelayMs: 1,
    }).generate({ prompt: "x", model: "a/b" }),
  ).rejects.toThrow("once");
  expect(seen.length).toBe(2);
});
test("resume validates identity and rejected cancellation is visible", async () => {
  const { impl, seen } = fakeFetch((e) =>
    e.url.endsWith("cancel")
      ? new Response("", { status: 400 })
      : json({ id: "other", status: "succeeded" }),
  );
  const client = predictionClient({ apiToken: "test", fetch: impl });
  await expect(
    client.wait({
      id: "job",
      model: null,
      status: "succeeded",
      output: null,
      predictSeconds: null,
      error: null,
    }),
  ).rejects.toThrow("identity");
  await expect(client.cancel("job")).rejects.toThrow();
  await expect(
    client.download("https://replicate.delivery.example/x"),
  ).rejects.toThrow();
  expect(seen.length).toBe(2);
});
test("checkpoint failure cancels and never repeats creation", async () => {
  const { impl, seen } = fakeFetch(() =>
    json({ id: "job", status: "processing" }),
  );
  const client = predictionClient({ apiToken: "test", fetch: impl });
  await expect(
    client.run(
      "a/b",
      {},
      {
        onUpdate: async () => {
          throw Error("checkpoint");
        },
      },
    ),
  ).rejects.toThrow("checkpoint");
  expect(seen.map((e) => e.url.split("/").pop())).toEqual([
    "predictions",
    "cancel",
  ]);
});
