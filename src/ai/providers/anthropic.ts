import { LocalProviderValidationError } from "../errors/providerError";
import { providerText, providerReader } from "../providerBody";
import { requestInputPreflight } from "../inputPreflight";
import type {
  AIChunk,
  AIProviderConfig,
  AIProviderContentBlock,
  AIProviderMessage,
  AIProviderStreamParams,
  AIProviderToolDefinition,
  AIToolResultClearing,
  AIUsage,
  ReasoningConfig,
} from "../../../types/ai";
import type {
  AnthropicConfig,
  AnthropicMessage,
  AnthropicRequestOptions,
  AnthropicSSEState,
  AnthropicServerTool,
} from "../../../types/anthropic";

// Opportunistic HTTP/2 multiplexing for outbound HTTPS (Bun 1.3.14+).
// The `protocol` option lands in @types/bun 1.3.14; widen locally for now.
// Hard-skip on non-HTTPS — Bun's h2 client throws HTTP2Unsupported on h2c.
type H2Init = RequestInit & { protocol?: "http2" };
const h2IfHttps = (url: string): H2Init =>
  url.startsWith("https://") ? { protocol: "http2" } : {};

import {
  cacheModelLimits,
  positiveTokenLimit,
  inputTokenCount,
} from "../inputCapacity";
import { instrumentAIProvider } from "./instrumentation";
import { ProviderError } from "../errors/providerError";
import {
  anthropicAcceptsForcedTool,
  anthropicEffortValue,
  anthropicReasoningMode,
  anthropicSupportsSampling,
  anthropicThinkingHeadroom,
  anthropicThinkingOff,
  resolveBudgetTokens,
} from "./reasoning";

const DEFAULT_BASE_URL = "https://api.anthropic.com";
const API_VERSION = "2023-06-01";
const DEFAULT_MAX_TOKENS = 32000;
const THINKING_OUTPUT_CEILING = 128_000;
const EVENT_PREFIX_LENGTH = 7;
const DATA_PREFIX_LENGTH = 6;

const isRecord = (val: unknown): val is Record<string, unknown> =>
  typeof val === "object" && val !== null;

const mapContentBlock = (block: AIProviderContentBlock) => {
  if (block.type === "thinking") {
    return {
      signature: block.signature,
      thinking: block.thinking,
      type: "thinking",
    };
  }

  if (block.type === "image") {
    return {
      source: block.source,
      type: "image",
    };
  }

  if (block.type === "document") {
    return {
      source: block.source,
      type: "document",
    };
  }

  if (block.type === "tool_result") {
    return {
      content: block.images?.length
        ? [
            { text: block.content, type: "text" },
            ...block.images.map((source) => ({ source, type: "image" })),
          ]
        : block.content,
      tool_use_id: block.tool_use_id,
      type: "tool_result",
    };
  }

  if (block.type === "tool_use") {
    if (block.providerData) return { ...block.providerData };
    return {
      id: block.id,
      input: block.input,
      name: block.name,
      type: "tool_use",
    };
  }

  if (block.type === "audio" || block.type === "video") {
    throw new Error(`Anthropic does not support ${block.type} content blocks`);
  }

  if (block.type === "provider_data") {
    return { ...block.data };
  }

  return { text: block.content, type: "text" };
};

const mapMessage = (msg: AIProviderMessage): AnthropicMessage => ({
  content:
    typeof msg.content === "string"
      ? msg.content
      : msg.content.map(mapContentBlock),
  role: msg.role === "system" ? "user" : msg.role,
});

const mapToolDefinition = (tool: AIProviderToolDefinition) => ({
  ...(tool.deferLoading ? { defer_loading: true } : {}),
  ...(tool.strict ? { strict: true } : {}),
  description: tool.description,
  input_schema: tool.input_schema,
  name: tool.name,
});

// Searches the deferred tools by natural language; the API runs it and
// expands what it finds inline, leaving the cached prefix untouched.
const TOOL_SEARCH_TOOL = {
  name: "tool_search_tool_bm25",
  type: "tool_search_tool_bm25_20251119",
} as const;
export const CONTEXT_MANAGEMENT_BETA = "context-management-2025-06-27";

const contextManagementFor = (clearing: AIToolResultClearing) => ({
  edits: [
    {
      ...(clearing.clearAtLeastInputTokens === undefined
        ? {}
        : {
            clear_at_least: {
              type: "input_tokens",
              value: clearing.clearAtLeastInputTokens,
            },
          }),
      ...(clearing.excludeTools?.length
        ? { exclude_tools: [...clearing.excludeTools] }
        : {}),
      ...(clearing.keepToolUses === undefined
        ? {}
        : { keep: { type: "tool_uses", value: clearing.keepToolUses } }),
      trigger: { type: "input_tokens", value: clearing.triggerInputTokens },
      type: "clear_tool_uses_20250919",
    },
  ],
});

const requestOptionsFor = (
  params: AIProviderStreamParams,
): AnthropicRequestOptions => {
  const raw = params.providerOptions?.anthropic;
  if (raw === undefined) return {};
  if (!isRecord(raw)) {
    throw new Error("providerOptions.anthropic must be an object");
  }
  if (raw.serverTools !== undefined && !Array.isArray(raw.serverTools)) {
    throw new Error("Anthropic serverTools must be an array");
  }

  return raw as AnthropicRequestOptions;
};

const assertDomains = (domains: readonly string[] | undefined) => {
  for (const domain of domains ?? []) {
    if (!domain || domain.includes("://")) {
      throw new Error(
        "Anthropic web-search domains must be non-empty bare domains without a scheme",
      );
    }
  }
};

const mapServerTool = (tool: AnthropicServerTool) => {
  const parameters = tool.parameters ?? {};
  if (parameters.allowedDomains && parameters.blockedDomains) {
    throw new LocalProviderValidationError(
      "Anthropic web search accepts allowedDomains or blockedDomains, not both",
    );
  }
  assertDomains(parameters.allowedDomains);
  assertDomains(parameters.blockedDomains);
  if (
    parameters.maxUses !== undefined &&
    (!Number.isInteger(parameters.maxUses) || parameters.maxUses < 1)
  ) {
    throw new Error("Anthropic web-search maxUses must be a positive integer");
  }
  if (
    parameters.responseInclusion !== undefined &&
    parameters.version !== "web_search_20260318"
  ) {
    throw new Error(
      "Anthropic web-search responseInclusion requires web_search_20260318",
    );
  }
  const location = parameters.userLocation;
  if (
    location &&
    !location.city &&
    !location.country &&
    !location.region &&
    !location.timezone
  ) {
    throw new Error(
      "Anthropic web-search userLocation requires a city, region, country, or timezone",
    );
  }

  return {
    ...(parameters.allowedCallers
      ? { allowed_callers: [...parameters.allowedCallers] }
      : {}),
    ...(parameters.allowedDomains
      ? { allowed_domains: [...parameters.allowedDomains] }
      : {}),
    ...(parameters.blockedDomains
      ? { blocked_domains: [...parameters.blockedDomains] }
      : {}),
    ...(parameters.maxUses === undefined
      ? {}
      : { max_uses: parameters.maxUses }),
    name: "web_search",
    ...(parameters.responseInclusion
      ? { response_inclusion: parameters.responseInclusion }
      : {}),
    type: parameters.version ?? "web_search_20250305",
    ...(location
      ? {
          user_location: {
            ...(location.city ? { city: location.city } : {}),
            ...(location.country ? { country: location.country } : {}),
            ...(location.region ? { region: location.region } : {}),
            ...(location.timezone ? { timezone: location.timezone } : {}),
            type: "approximate",
          },
        }
      : {}),
  };
};

// Attach an ephemeral cache breakpoint to the final content block of a message.
// `content` may be a bare string (collapse to a single cached text block) or an
// array of blocks (clone the last block and tag it). Returns a new message; the
// input is left untouched.
const cacheLastContentBlock = (msg: AnthropicMessage): AnthropicMessage => {
  const cacheControl = { type: "ephemeral" };

  if (typeof msg.content === "string") {
    return {
      content: [
        { cache_control: cacheControl, text: msg.content, type: "text" },
      ],
      role: msg.role,
    };
  }

  if (msg.content.length === 0) return msg;

  const blocks = [...msg.content];
  blocks[blocks.length - 1] = {
    ...blocks[blocks.length - 1],
    cache_control: cacheControl,
  };

  return { content: blocks, role: msg.role };
};

const buildRequestBody = (
  params: AIProviderStreamParams,
  configuredMax: number,
  configCaching: boolean,
) => {
  // Per-call override wins over the provider default, so a caller can opt a
  // known one-shot out of the 1.25x cache-write (or force caching on).
  const caching = params.promptCaching ?? configCaching;
  // The system block specifically can be overridden by the legacy
  // `cacheSystemPrompt` (tri-state: true/false force it; undefined follows the
  // effective `caching`).
  const cacheSystem = params.cacheSystemPrompt ?? caching;
  const options = requestOptionsFor(params);

  const messages: AnthropicMessage[] = params.messages
    .filter((msg) => msg.role !== "system")
    .map(mapMessage);

  // Rolling prefix breakpoints: when there is prior history, mark the final
  // content block of the last message so the next turn reads this turn's
  // prefix from cache. Skipped on the first turn (nothing to reuse yet).
  //
  // Also mark the latest earlier user message: in an agent loop that is where
  // the previous request's breakpoint sat, so this request finds that entry
  // by exact position. Relying on the API's automatic lookback alone missed
  // it intermittently: a production Studio build re-wrote its whole history
  // (40-53k tokens) on 7 of 48 requests while the identical prefix was
  // cached, and those writes were half the build's cost. Tools, system and
  // these two keep within Anthropic's limit of four breakpoints.
  if (caching && messages.length > 1) {
    const lastIndex = messages.length - 1;
    const last = messages[lastIndex];
    if (last) {
      messages[lastIndex] = cacheLastContentBlock(last);
    }
    const previousUserIndex = messages.findLastIndex(
      (message, index) => index < lastIndex - 1 && message.role === "user",
    );
    const previous = messages[previousUserIndex];
    if (previous) {
      messages[previousUserIndex] = cacheLastContentBlock(previous);
    }
  }

  // Per-call `params.maxTokens` wins over the per-provider configured default.
  const max =
    typeof params.maxTokens === "number" ? params.maxTokens : configuredMax;

  const body: Record<string, unknown> = {
    max_tokens: max,
    messages,
    model: params.model,
    stream: true,
  };

  if (params.systemPrompt) {
    body.system = cacheSystem
      ? [
          {
            cache_control: { type: "ephemeral" },
            text: params.systemPrompt,
            type: "text",
          },
        ]
      : params.systemPrompt;
  }

  const clientTools: Array<Record<string, unknown>> =
    params.tools?.map(mapToolDefinition) ?? [];
  const deferring = clientTools.some((tool) => tool.defer_loading === true);
  // Tool schemas are the most stable prefix — cache them whenever enabled.
  // The breakpoint goes on the last tool that loads up front: a deferred tool
  // is outside the prefix, and the API refuses cache_control on one.
  const lastLoaded = clientTools.findLastIndex(
    (tool) => tool.defer_loading !== true,
  );
  if (caching && lastLoaded >= 0) {
    clientTools[lastLoaded] = {
      ...clientTools[lastLoaded],
      cache_control: { type: "ephemeral" },
    };
  }
  const serverTools = (options.serverTools ?? []).map(mapServerTool);
  const tools = [
    ...clientTools,
    ...(deferring ? [TOOL_SEARCH_TOOL] : []),
    ...serverTools,
  ];
  if (tools.length > 0) {
    body.tools = tools;
    if (params.toolChoice === "auto" || params.toolChoice === "none") {
      body.tool_choice = { type: params.toolChoice };
    } else if (params.toolChoice && !anthropicAcceptsForcedTool(params.model)) {
      // These models refuse a forced tool with a 400; `auto` with the
      // caller's tools is the documented substitute, and callers that
      // need the call (generateObjectAI) already ask again without one.
      body.tool_choice = { type: "auto" };
    } else if (params.toolChoice === "required") {
      body.tool_choice = { type: "any" };
    } else if (params.toolChoice && typeof params.toolChoice === "object") {
      body.tool_choice = { name: params.toolChoice.name, type: "tool" };
    }
  }

  if (params.stopSequences && params.stopSequences.length > 0) {
    body.stop_sequences = params.stopSequences;
  }

  if (params.toolResultClearing) {
    body.context_management = contextManagementFor(params.toolResultClearing);
  }

  const off =
    params.reasoning?.effort === "none"
      ? anthropicThinkingOff(params.model)
      : undefined;
  const reasoning: ReasoningConfig | undefined =
    off === "lowest_effort" ? { effort: "low" } : params.reasoning;
  const mode =
    reasoning && reasoning.effort !== "none"
      ? anthropicReasoningMode(params.model)
      : "none";
  if (off === "disabled" || off === "between_tools")
    body.thinking = { type: off };
  const thinkingActive = mode !== "none";

  // Sampling params (temperature/top_p) are rejected outright by Opus 4.7/4.8 and
  // Fable/Mythos, and conflict with thinking on the models that do accept them —
  // so only send them when the model allows sampling AND thinking is off.
  if (!thinkingActive && anthropicSupportsSampling(params.model)) {
    if (typeof params.temperature === "number") {
      body.temperature = params.temperature;
    }
    if (typeof params.topP === "number") body.top_p = params.topP;
  }

  const effort =
    mode === "effort" && reasoning
      ? anthropicEffortValue(params.model, reasoning)
      : null;
  if (mode === "effort" || mode === "adaptive") {
    body.thinking = { type: "adaptive" };
    if (effort) body.output_config = { effort };
  } else if (mode === "legacy" && reasoning) {
    const budget = resolveBudgetTokens(reasoning);
    if (budget) {
      body.thinking = { budget_tokens: budget, type: "enabled" };
      // Extended thinking requires headroom: budget tokens + room to answer.
      body.max_tokens = Math.max(max, budget + max);
    }
  }
  // A caller's maxTokens sizes the answer. Thinking spends max_tokens too, so
  // a request that will think gets room for it on top, as the legacy budget
  // path above does.
  // Headroom never lifts a request past the 128K output every model that
  // thinks by default allows, and never lowers what the caller asked for.
  if (typeof params.maxTokens === "number" && mode !== "legacy")
    body.max_tokens = Math.max(
      max,
      Math.min(
        THINKING_OUTPUT_CEILING,
        max + anthropicThinkingHeadroom(params.model, body.thinking, effort),
      ),
    );

  return body;
};

const classifyLine = (line: string) => {
  if (line.startsWith("event: ")) {
    return {
      field: "event" as const,
      value: line.slice(EVENT_PREFIX_LENGTH),
    };
  }

  if (line.startsWith("data: ")) {
    return {
      field: "data" as const,
      value: line.slice(DATA_PREFIX_LENGTH),
    };
  }

  return undefined;
};

const applyClassified = (
  acc: { eventData: string; eventType: string },
  classified: { field: "event" | "data"; value: string } | undefined,
) => {
  if (!classified) {
    return acc;
  }

  if (classified.field === "event") {
    return { eventData: acc.eventData, eventType: classified.value };
  }

  return { eventData: classified.value, eventType: acc.eventType };
};

const parseEventLines = (event: string) =>
  event
    .split("\n")
    .reduce((acc, line) => applyClassified(acc, classifyLine(line)), {
      eventData: "",
      eventType: "",
    });

const safeParse = (text: string) => {
  try {
    const result: unknown = JSON.parse(text);

    return result;
  } catch {
    return undefined;
  }
};

const tryParseJson = (text: string) => {
  const result = safeParse(text);

  if (isRecord(result)) {
    return result;
  }

  return undefined;
};

const getRecord = (obj: Record<string, unknown>, key: string) => {
  const val = obj[key];

  if (isRecord(val)) {
    return val;
  }

  return undefined;
};

const getString = (obj: Record<string, unknown>, key: string) => {
  const val = obj[key];

  if (typeof val === "string") {
    return val;
  }

  return "";
};

const getNumber = (obj: Record<string, unknown>, key: string) => {
  const val = obj[key];

  if (typeof val === "number") {
    return val;
  }

  return 0;
};

// Report a streaming tool input every 2 KB: often enough to look alive,
// rarely enough that a large file adds a few dozen small events.
const TOOL_INPUT_PROGRESS_CHARS = 2048;
const TOOL_INPUT_FIELD_MAX_CHARS = 200;
// Reads a JSON string starting at `start` (its opening quote); returns the
// raw text between the quotes and the index after the closing one, or
// undefined while the string is still arriving.
const readJsonString = (json: string, start: number) => {
  for (let index = start + 1; index < json.length; index += 1) {
    if (json[index] === "\\") index += 1;
    else if (json[index] === '"')
      return { end: index + 1, raw: json.slice(start + 1, index) };
  }

  return undefined;
};

const decodeJsonString = (raw: string) => {
  try {
    const value: unknown = JSON.parse(`"${raw}"`);

    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
};

// Top-level string fields already complete in a partial JSON object, such as
// a tool's path or name. Nested values and string contents are skipped, so a
// file whose text contains "path": "x" reports nothing from it.
const completeStringFields = (partialJson: string) => {
  const fields: Record<string, string> = {};
  let depth = 0;
  let key: string | undefined;
  let index = 0;
  while (index < partialJson.length) {
    const character = partialJson[index];
    if (character === '"') {
      const text = readJsonString(partialJson, index);
      if (!text) break;
      if (depth === 1 && key === undefined) {
        const after = partialJson.slice(text.end).trimStart();
        if (after.startsWith(":")) key = text.raw;
      } else if (depth === 1 && key !== undefined) {
        const value = decodeJsonString(text.raw);
        if (value !== undefined && value.length <= TOOL_INPUT_FIELD_MAX_CHARS)
          fields[key] = value;
        key = undefined;
      }
      index = text.end;
      continue;
    }
    if (character === "{" || character === "[") depth += 1;
    else if (character === "}" || character === "]") depth -= 1;
    else if (character === "," && depth === 1) key = undefined;
    index += 1;
  }

  return fields;
};

const toolInputProgress = (state: AnthropicSSEState): AIChunk => {
  state.toolInputReported = state.toolInputJson.length;

  return {
    fields: completeStringFields(state.toolInputJson),
    id: state.currentToolId,
    name: state.currentToolName,
    receivedChars: state.toolInputJson.length,
    type: "tool_input",
  };
};

const handleContentBlockStart = (
  parsed: Record<string, unknown>,
  state: AnthropicSSEState,
) => {
  const block = getRecord(parsed, "content_block");

  if (block && block.type === "tool_use") {
    state.currentToolId = getString(block, "id");
    state.currentToolName = getString(block, "name");
    state.toolInputJson = "";
    state.toolInputReported = 0;
    state.isThinkingBlock = false;
    state.currentProviderBlock = undefined;

    return toolInputProgress(state);
  } else if (block && block.type === "thinking") {
    state.isThinkingBlock = true;
    state.thinkingSignature = "";
    state.currentProviderBlock = undefined;
  } else {
    state.isThinkingBlock = false;
    state.currentProviderBlock =
      block && block.type !== "text" ? { ...block } : undefined;
    state.providerBlockInputJson = "";
  }

  return undefined;
};

const handleContentBlockDelta = (
  parsed: Record<string, unknown>,
  state: AnthropicSSEState,
) => {
  const delta = getRecord(parsed, "delta");

  if (!delta) {
    return undefined;
  }

  if (delta.type === "thinking_delta") {
    return {
      content: getString(delta, "thinking"),
      type: "thinking",
    } satisfies AIChunk;
  }

  if (delta.type === "text_delta") {
    return {
      content: getString(delta, "text"),
      type: "text",
    } satisfies AIChunk;
  }

  if (delta.type === "citations_delta") {
    const citation = getRecord(delta, "citation");
    if (
      citation?.type === "web_search_result_location" &&
      getString(citation, "url")
    ) {
      return {
        content: getString(citation, "cited_text") || undefined,
        title: getString(citation, "title") || undefined,
        type: "citation",
        url: getString(citation, "url"),
      } satisfies AIChunk;
    }
  }

  if (delta.type === "input_json_delta") {
    if (state.currentProviderBlock) {
      state.providerBlockInputJson += getString(delta, "partial_json");
    } else {
      state.toolInputJson += getString(delta, "partial_json");
      if (
        state.toolInputJson.length - state.toolInputReported >=
        TOOL_INPUT_PROGRESS_CHARS
      )
        return toolInputProgress(state);
    }
  }

  if (delta.type === "signature_delta") {
    state.thinkingSignature += getString(delta, "signature");
  }

  return undefined;
};

const handleContentBlockStop = (state: AnthropicSSEState) => {
  // Emit thinking signature when thinking block completes
  if (state.isThinkingBlock && state.thinkingSignature) {
    state.isThinkingBlock = false;
    const signature = state.thinkingSignature;
    state.thinkingSignature = "";

    return {
      content: "",
      signature,
      type: "thinking",
    } satisfies AIChunk;
  }

  if (state.currentProviderBlock) {
    const data = { ...state.currentProviderBlock };
    if (state.providerBlockInputJson) {
      data.input =
        tryParseJson(state.providerBlockInputJson) ??
        state.providerBlockInputJson;
    }
    state.currentProviderBlock = undefined;
    state.providerBlockInputJson = "";
    return {
      data,
      provider: state.providerName,
      type: "provider_event",
    } satisfies AIChunk;
  }

  if (!state.currentToolId) {
    return undefined;
  }

  const input = tryParseJson(state.toolInputJson) ?? state.toolInputJson;

  const chunk: AIChunk = {
    id: state.currentToolId,
    input,
    name: state.currentToolName,
    type: "tool_use",
  };

  state.currentToolId = "";
  state.currentToolName = "";
  state.toolInputJson = "";

  return chunk;
};

const extractUsage = (
  usageRecord: Record<string, unknown> | undefined,
  existingUsage: AIUsage | undefined,
) => {
  if (!usageRecord) {
    return existingUsage;
  }

  const normalized: AIUsage = {
    cacheReadInputTokens:
      getNumber(usageRecord, "cache_read_input_tokens") ||
      existingUsage?.cacheReadInputTokens ||
      0,
    cacheWriteInputTokens:
      getNumber(usageRecord, "cache_creation_input_tokens") ||
      existingUsage?.cacheWriteInputTokens ||
      0,
    inputTokens:
      getNumber(usageRecord, "input_tokens") || existingUsage?.inputTokens || 0,
    outputTokens:
      getNumber(usageRecord, "output_tokens") ||
      existingUsage?.outputTokens ||
      0,
    costCredits: getNumber(usageRecord, "cost") || existingUsage?.costCredits,
    reasoningTokens:
      getNumber(usageRecord, "reasoning_tokens") ||
      existingUsage?.reasoningTokens,
    upstreamInferenceCostCredits:
      getNumber(
        getRecord(usageRecord, "cost_details") ?? {},
        "upstream_inference_cost",
      ) || existingUsage?.upstreamInferenceCostCredits,
  };
  const serverToolUse = getRecord(usageRecord, "server_tool_use");
  if (serverToolUse) {
    normalized.serverToolUse = Object.fromEntries(
      Object.entries(serverToolUse).filter(
        (entry): entry is [string, number] => typeof entry[1] === "number",
      ),
    );
  }

  return normalized;
};

const mergeMetadata = (
  source: Record<string, unknown>,
  state: AnthropicSSEState,
) => {
  const providerMetadata = getRecord(source, "openrouter_metadata");
  const generationId = getString(source, "id") || undefined;
  const model = getString(source, "model") || undefined;
  const provider = getString(source, "provider") || undefined;
  const serviceTier = getString(source, "service_tier") || undefined;
  if (!providerMetadata && !generationId && !model && !provider && !serviceTier)
    return;
  state.metadata = {
    ...state.metadata,
    generationId: generationId ?? state.metadata?.generationId,
    model: model ?? state.metadata?.model,
    provider: provider ?? state.metadata?.provider,
    providerMetadata: {
      ...state.metadata?.providerMetadata,
      ...providerMetadata,
    },
    serviceTier: serviceTier ?? state.metadata?.serviceTier,
  };
};

const handleMessageDelta = (
  parsed: Record<string, unknown>,
  state: AnthropicSSEState,
) => {
  const deltaUsage = getRecord(parsed, "usage");
  state.usage = extractUsage(deltaUsage, state.usage);

  const delta = getRecord(parsed, "delta");
  const stopReason = delta ? getString(delta, "stop_reason") : "";
  if (stopReason) state.stopReason = stopReason;
  const details = delta ? getRecord(delta, "stop_details") : undefined;
  if (details)
    state.stopDetails = {
      category: getString(details, "category") || undefined,
      explanation: getString(details, "explanation") || undefined,
    };
};

const handleMessageStart = (
  parsed: Record<string, unknown>,
  state: AnthropicSSEState,
) => {
  const message = getRecord(parsed, "message");

  if (!message) {
    return;
  }

  const startUsage = getRecord(message, "usage");
  state.usage = extractUsage(startUsage, state.usage);
  mergeMetadata(message, state);
};

const handleError = (
  parsed: Record<string, unknown>,
  state: AnthropicSSEState,
) => {
  const error = getRecord(parsed, "error");
  const errorMessage = error ? getString(error, "message") : "";
  const nativeErrorType = error ? getString(error, "type") : "";
  const errorType = error
    ? getString(error, "error_type") || nativeErrorType
    : "";

  // Mid-stream error events (e.g. "overloaded_error") — overloaded/rate-limit
  // types are retryable; everything else is treated as a hard failure.
  const retryable =
    errorType === "provider_overloaded" ||
    errorType === "rate_limit_exceeded" ||
    errorType === "provider_unavailable" ||
    errorType === "server" ||
    nativeErrorType === "overloaded_error" ||
    nativeErrorType === "rate_limit_error" ||
    nativeErrorType === "api_error";

  throw new ProviderError({
    message: errorMessage || "Anthropic API error",
    metadata: error,
    provider: state.providerName,
    retryable,
    type: errorType || null,
  });
};

const processEvent = (
  eventType: string,
  parsed: Record<string, unknown>,
  state: AnthropicSSEState,
) => {
  switch (eventType) {
    case "content_block_start": {
      return handleContentBlockStart(parsed, state);
    }

    case "content_block_delta": {
      return handleContentBlockDelta(parsed, state);
    }

    case "content_block_stop": {
      return handleContentBlockStop(state);
    }

    case "message_delta": {
      handleMessageDelta(parsed, state);
      mergeMetadata(parsed, state);

      return state.usage
        ? {
            type: "usage_update" as const,
            usage: state.usage,
            metadata: state.metadata,
            final: false,
          }
        : undefined;
    }

    case "message_start": {
      handleMessageStart(parsed, state);

      return state.usage
        ? {
            type: "usage_update" as const,
            usage: state.usage,
            metadata: state.metadata,
            final: false,
          }
        : undefined;
    }

    case "message_stop": {
      mergeMetadata(parsed, state);
      return {
        stopReason: state.stopReason,
        ...(state.stopDetails ? { stopDetails: state.stopDetails } : {}),
        metadata: state.metadata,
        type: "done" as const,
        usage: state.usage,
      };
    }

    case "error": {
      handleError(parsed, state);

      return undefined;
    }

    default: {
      return undefined;
    }
  }
};

const processSingleEvent = (event: string, state: AnthropicSSEState) => {
  if (!event.trim()) {
    return undefined;
  }

  const { eventData, eventType } = parseEventLines(event);

  if (!eventData) {
    return undefined;
  }

  const parsed = tryParseJson(eventData);

  if (!parsed) {
    return undefined;
  }

  return processEvent(eventType, parsed, state);
};

// Parse and yield each event before parsing the next. A later error in the same
// network frame must not discard usage already reported earlier in that frame.
async function* parseSSEStream(
  body: ReadableStream<Uint8Array>,
  providerName: string,
  signal?: AbortSignal,
) {
  const reader = providerReader(body, signal);
  const decoder = new TextDecoder("utf8", { fatal: true });
  const state: AnthropicSSEState = {
    buffer: "",
    currentToolId: "",
    currentToolName: "",
    isThinkingBlock: false,
    stopReason: "",
    thinkingSignature: "",
    toolInputJson: "",
    toolInputReported: 0,
    usage: undefined,
    providerName,
    providerBlockInputJson: "",
  };
  try {
    while (true) {
      signal?.throwIfAborted();
      // eslint-disable-next-line no-await-in-loop -- Pull and expose events in wire order.
      const { done, value } = await reader.read();
      if (done) throw Error("Incomplete provider stream");
      const events = (
        state.buffer + decoder.decode(value, { stream: true })
      ).split("\n\n");
      state.buffer = events.pop() ?? "";
      for (const event of events) {
        const chunk = processSingleEvent(event, state);
        if (!chunk) continue;
        if (chunk.type === "tool_input" && chunk.receivedChars === 0)
          yield {
            type: "tool_input_start" as const,
            id: chunk.id,
            name: chunk.name,
          };
        yield chunk;
        if (chunk.type === "done") return;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

const fetchAndStream = async function* (
  baseUrl: string,
  config: AnthropicConfig,
  params: AIProviderStreamParams,
  configuredMax: number,
  promptCaching: boolean,
  providerName: string,
) {
  const builtBody = buildRequestBody(params, configuredMax, promptCaching);
  const body = config.transformRequestBody
    ? config.transformRequestBody(builtBody, params)
    : builtBody;

  const target = `${baseUrl}/v1/messages`;
  const fetchImpl = config.fetch ?? fetch;
  const token = config.tokenSource
    ? await Promise.resolve(config.tokenSource())
    : config.apiKey!;
  const suppliedHeaders =
    typeof config.headers === "function"
      ? await config.headers(params)
      : (config.headers ?? {});
  const requestHeaders = new Headers(suppliedHeaders);
  requestHeaders.set("Content-Type", "application/json");
  if (body.context_management !== undefined) {
    const betas = (requestHeaders.get("anthropic-beta") ?? "")
      .split(",")
      .map((beta) => beta.trim())
      .filter(Boolean);
    if (!betas.includes(CONTEXT_MANAGEMENT_BETA))
      requestHeaders.set(
        "anthropic-beta",
        [...betas, CONTEXT_MANAGEMENT_BETA].join(","),
      );
  }
  if (config.authStyle === "bearer") {
    requestHeaders.set("Authorization", `Bearer ${token}`);
  } else {
    requestHeaders.set("anthropic-version", API_VERSION);
    requestHeaders.set("x-api-key", token);
  }
  const response = await fetchImpl(target, {
    ...h2IfHttps(target),
    body: JSON.stringify(body),
    headers: requestHeaders,
    redirect: "error",
    method: "POST",
    signal: params.signal,
  });

  if (!response.ok) {
    const errorText = await providerText(response);

    throw ProviderError.fromResponse(providerName, response.status, errorText);
  }

  if (!response.body) {
    throw new ProviderError({
      message: `${providerName} Messages API returned no response body`,
      provider: providerName,
      retryable: true,
    });
  }

  yield* parseSSEStream(response.body, providerName, params.signal);
};

export const anthropic = (config: AnthropicConfig): AIProviderConfig => {
  if (!config.apiKey && !config.tokenSource)
    throw new Error("anthropic() requires either apiKey or tokenSource");
  const baseUrl = config.baseUrl ?? DEFAULT_BASE_URL;
  const configuredMax = config.maxTokens ?? DEFAULT_MAX_TOKENS;
  const promptCaching = config.promptCaching ?? true;
  const providerName = config.providerName ?? "anthropic";

  const capacityRequest = async (
    params: AIProviderStreamParams,
    path: string,
    body?: Record<string, unknown>,
  ) => {
    const token = config.tokenSource
      ? await config.tokenSource()
      : config.apiKey!;
    const headers = new Headers(
      typeof config.headers === "function"
        ? await config.headers(params)
        : config.headers,
    );
    headers.set("Content-Type", "application/json");
    if (config.authStyle === "bearer")
      headers.set("Authorization", `Bearer ${token}`);
    else {
      headers.set("anthropic-version", API_VERSION);
      headers.set("x-api-key", token);
    }
    return requestInputPreflight({
      payload: body,
      provider: "anthropic",
      model: params.model,
      operation: body ? "count_tokens" : "model_limits",
      signal: params.signal,
      request: (signal) =>
        (config.fetch ?? fetch)(`${baseUrl}${path}`, {
          redirect: "error",
          method: body ? "POST" : "GET",
          headers,
          body: body ? JSON.stringify(body) : undefined,
          signal,
        }),
    });
  };
  // Anthropic's token-counting guide excludes hosted search/fetch/code/tool-search,
  // even though the generated API schema lists them. Count the supported caller
  // payload only; generation retains the full body and validates hosted context.
  const countingRequest = (params: AIProviderStreamParams) => {
    const built = buildRequestBody(params, configuredMax, promptCaching);
    const body = config.transformRequestBody
      ? config.transformRequestBody(built, params)
      : built;
    const counted: Record<string, unknown> = {};
    for (const key of [
      "model",
      "messages",
      "system",
      "tools",
      "tool_choice",
      "thinking",
    ])
      if (body[key] !== undefined) counted[key] = body[key];
    const tools = Array.isArray(body.tools) ? body.tools : [];
    const hosted = tools.filter(
      (tool) =>
        isRecord(tool) &&
        typeof tool.type === "string" &&
        /^(web_search_|web_fetch_|code_execution_|bash_code_execution_|text_editor_code_execution_|tool_search_tool_)/u.test(
          tool.type,
        ),
    );
    const scope =
      hosted.length > 0 || body.mcp_servers !== undefined
        ? ("caller-input" as const)
        : ("request" as const);
    if (hosted.length > 0) {
      // Without the search tool a deferred tool is counted as loaded: an
      // overcount, which is the safe side of a capacity check.
      const clientTools = tools
        .filter((tool) => !hosted.includes(tool))
        .map((tool) => {
          if (!isRecord(tool) || tool.defer_loading === undefined) return tool;
          const { defer_loading: _deferred, ...loaded } = tool;
          return loaded;
        });
      if (clientTools.length) counted.tools = clientTools;
      else delete counted.tools;
      const choice = counted.tool_choice;
      if (
        !clientTools.length ||
        (isRecord(choice) &&
          choice.type === "tool" &&
          hosted.some((tool) => isRecord(tool) && tool.name === choice.name))
      )
        delete counted.tool_choice;
    }
    return { counted, scope };
  };
  const inputCapacity = {
    outputTokens: (params: AIProviderStreamParams) => {
      const built = buildRequestBody(params, configuredMax, promptCaching);
      const body = config.transformRequestBody
        ? config.transformRequestBody(built, params)
        : built;
      return positiveTokenLimit(body.max_tokens);
    },
    getLimits: cacheModelLimits(
      async (params) => {
        const data = await capacityRequest(
          params,
          `/v1/models/${encodeURIComponent(params.model)}`,
        );
        const context = positiveTokenLimit(data.max_input_tokens);
        return {
          maxInputTokens: context,
          contextWindowTokens: context,
          maxOutputTokens: positiveTokenLimit(data.max_tokens),
        };
      },
      config.tokenSource || typeof config.headers === "function" ? 0 : 300_000,
    ),
    countScope: (params: AIProviderStreamParams) =>
      countingRequest(params).scope,
    countTokens: async (params: AIProviderStreamParams) => {
      const { counted } = countingRequest(params);
      return inputTokenCount(
        (await capacityRequest(params, "/v1/messages/count_tokens", counted))
          .input_tokens,
      );
    },
  };
  return instrumentAIProvider(
    {
      inputCapacity,
      stream: (params: AIProviderStreamParams) =>
        fetchAndStream(
          baseUrl,
          config,
          params,
          configuredMax,
          promptCaching,
          providerName,
        ),
    },
    providerName,
  );
};
