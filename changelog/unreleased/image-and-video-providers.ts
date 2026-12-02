import { change } from "@absolutejs/changelog";

export default change({
  kind: "added",
  summary:
    "Image and video generation behind one interface: OpenAI's Images API, Gemini's image models and anything on Replicate, with token or per-image usage, retries and a remote provider for apps that hold no keys",
  symbols: [
    "AIImageProvider",
    "AIImageRequest",
    "AIImageResult",
    "AIImageUsage",
    "AIImageInput",
    "AIGeneratedImage",
    "openaiImages",
    "geminiImages",
    "replicateImages",
    "replicateImageInput",
    "createImageProvider",
    "withImageResilience",
    "remoteImageProvider",
    "parseImageRequest",
    "AIImageRequestError",
    "AIVideoProvider",
    "AIVideoRequest",
    "AIVideoResult",
    "replicateVideos",
    "replicateVideoInput",
    "replicate",
    "ReplicatePrediction",
    "replicateOutputUrls",
    "replicateOutputText",
  ],
  detail:
    "`openaiImages` calls generations for a new image and edits when the request carries images (JSON first, multipart for endpoints that only take forms), and reports the image model's text and image input tokens apart, as they are priced. `geminiImages` sends the prompt and images in one generateContent turn and skips a thinking model's draft images. `replicateImages` and `replicateVideos` run one prediction per request on the shared `replicate` client, which polls, retries transient failures, cancels on abort or timeout, uploads large inputs and runs a community model by its latest version; input builders cover FLUX Kontext, Fill and 2, Kling and Seedance, and any model can supply its own. `withImageResilience` retries only what can succeed later. `remoteImageProvider` and `parseImageRequest` let a sandbox or browser app ask a server that holds the keys, which bounds the request and refuses image URLs unless allowed.",
});
