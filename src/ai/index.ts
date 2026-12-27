export {
  paidTool,
  withSpendRun,
  withZeroCostSpend,
} from "@absolutejs/billing/spend";
export { withProviderRequestTimeout } from "./providerRequestTimeout";
export { StructuredOutputError } from "./structuredOutputError";
export { aiChat } from "../plugins/aiChat";
export { streamAI } from "./streamAI";
export { streamAIToSSE } from "./streamAIToSSE";
export { toolOutputText, toolOutputModelText } from "./toolOutput";
export { streamAIWithTools } from "./streamAIWithTools";
export {
  createProviderProxyResponse,
  parseProviderProxyParams,
  remoteProvider,
} from "./providerProxy";
export type {
  ProviderProxyResponseOptions,
  ProviderProxyStreamParams,
  RemoteProviderConfig,
} from "./providerProxy";
export type {
  StreamAIWithToolsEvent,
  StreamAIWithToolsOptions,
  StreamAIWithToolsSummary,
} from "./streamAIWithTools";
export * from "./ui";
export {
  generateAI,
  generateAIWithTools,
  generateObjectAI,
} from "./generateAI";
export { strictToolSchema } from "./strictToolSchema";
export type {
  GenerateAIOptions,
  GenerateAIResult,
  GenerateAIToolCall,
  GenerateAIWithToolsOptions,
  GenerateAIWithToolsResult,
  GenerateObjectAIOptions,
  GenerateObjectAIResult,
} from "./generateAI";
export { createConversationManager } from "./conversationManager";
export { resolveRenderers } from "./htmxRenderers";
export { createMemoryStore } from "./memoryStore";
export { createSyncConversationStore } from "./syncConversationStore";
export type {
  SyncConversationStore,
  SyncConversationStoreOptions,
} from "./syncConversationStore";
export { generateId, parseAIMessage, serializeAIMessage } from "./protocol";
export { serverMessageToAction } from "./client/actions";
export { createAIConnection } from "./client/connection";
export { createAIStream } from "./client/createAIStream";
export type { CreateAIStream } from "./client/createAIStream";
export {
  openaiCompatible,
  google,
  xai,
  deepseek,
  mistralai,
  alibaba,
  meta,
  moonshot,
} from "./providers/openaiCompatible";
export { openaiResponses } from "./providers/openaiResponses";
export { gemini } from "./providers/gemini";
export { anthropic } from "./providers/anthropic";
export type {
  AnthropicConfig,
  AnthropicRequestOptions,
  AnthropicServerTool,
  AnthropicWebSearchLocation,
  AnthropicWebSearchParameters,
} from "../../types/anthropic";
export { ollama } from "./providers/ollama";
export { openai } from "./providers/openai";
export {
  createOpenRouterAuthorizationUrl,
  createOpenRouterClient,
  createOpenRouterKeyLinks,
  estimateOpenRouterCost,
  estimateOpenRouterModelCost,
  exchangeOpenRouterAuthCode,
  generateOpenRouterPKCE,
  openrouter,
  openrouterMessages,
  openrouterResponses,
  openRouterModelMatchesRule,
  verifyOpenRouterWebhookSignature,
} from "./providers/openrouter";
export type {
  OpenRouterActivityItem,
  OpenRouterActivityQuery,
  OpenRouterAdvisorParameters,
  OpenRouterAnalyticsMeta,
  OpenRouterAnalyticsQuery,
  OpenRouterAnalyticsResponse,
  OpenRouterAuthCodeExchangeRequest,
  OpenRouterAuthCodeExchangeResponse,
  OpenRouterAutoRouterCostTier,
  OpenRouterAutoRouterPlugin,
  OpenRouterAuthorizationUrlOptions,
  OpenRouterBatch,
  OpenRouterBatchEndpoint,
  OpenRouterBatchRequest,
  OpenRouterBatchResult,
  OpenRouterBatchStatus,
  OpenRouterChatRequest,
  OpenRouterChatResponse,
  OpenRouterClient,
  OpenRouterClientConfig,
  OpenRouterConfig,
  OpenRouterCostEstimate,
  OpenRouterCostUnits,
  OpenRouterCreateAuthCodeRequest,
  OpenRouterCreateAuthCodeResponse,
  OpenRouterCreateBatchRequest,
  OpenRouterCreateWorkspaceRequest,
  OpenRouterDataCollection,
  OpenRouterEmbeddingRequest,
  OpenRouterEmbeddingResponse,
  OpenRouterFile,
  OpenRouterFileList,
  OpenRouterHttpRequestOptions,
  OpenRouterImageModelEndpoint,
  OpenRouterImageModelEndpoints,
  OpenRouterImageRequest,
  OpenRouterImageResponse,
  OpenRouterImageStreamEvent,
  OpenRouterImageGenerationParameters,
  OpenRouterMaxPrice,
  OpenRouterModel,
  OpenRouterModelList,
  OpenRouterModelQuery,
  OpenRouterPerformancePreference,
  OpenRouterPlugin,
  OpenRouterPKCE,
  OpenRouterPreset,
  OpenRouterPresetInferenceRequest,
  OpenRouterPresetResponse,
  OpenRouterPresetVersion,
  OpenRouterPresetVersionResponse,
  OpenRouterPricing,
  OpenRouterPricingKey,
  OpenRouterProviderRouting,
  OpenRouterQuantization,
  OpenRouterRequestOptions,
  OpenRouterRerankRequest,
  OpenRouterRerankResponse,
  OpenRouterResponseCache,
  OpenRouterResponsesRequest,
  OpenRouterServerTool,
  OpenRouterShellParameters,
  OpenRouterServiceTier,
  OpenRouterSpeechRequest,
  OpenRouterSort,
  OpenRouterSortStrategy,
  OpenRouterTrace,
  OpenRouterFusionPlugin,
  OpenRouterFusionServerToolParameters,
  OpenRouterResponseHealingPlugin,
  OpenRouterSubagentParameters,
  OpenRouterTaskClassifications,
  OpenRouterTranscriptionRequest,
  OpenRouterTranscriptionResponse,
  OpenRouterVideoJob,
  OpenRouterVideoRequest,
  OpenRouterVideoWebhookEvent,
  OpenRouterWorkspace,
  OpenRouterWorkspaceBudget,
  OpenRouterWorkspaceBudgetInterval,
  OpenRouterWorkspaceMember,
  OpenRouterWorkspaceOptions,
  OpenRouterWebFetchParameters,
  OpenRouterWebSearchParameters,
  OpenRouterWebSearchPlugin,
  OpenRouterZdrEndpoint,
} from "./providers/openrouter";
export { createOAuth2ClientCredentialsTokenSource } from "./providers/oauth2TokenSource";
export type { OAuth2ClientCredentialsConfig } from "./providers/oauth2TokenSource";
export {
  ProviderError,
  PROVIDER_STATUS_PAGES,
  providerStatusPage,
} from "./errors/providerError";
export type { ProviderErrorInit } from "./errors/providerError";
export {
  getProviderHealth,
  withResilience,
  configureProviderResilience,
  resetProviderHealth,
  setProviderAvailability,
} from "./resilience";
export type { ProviderHealth, ResilienceConfig } from "./resilience";
export {
  fetchProviderApiStatus,
  startProviderStatusMonitor,
} from "./providerStatusMonitor";
export type {
  ProviderApiStatus,
  ProviderStatusMonitorOptions,
} from "./providerStatusMonitor";
export * from "../../types/ai";
export type { SessionStore } from "../../types/session";

export { AIInputError, inspectAIInput } from "./inputCapacity";
export type { AIModelLimits, AIInputCapacity } from "./inputCapacity";
export { prepareAITextInput, prepareAITextInputStep } from "./prepareTextInput";
export type {
  PreparedAITextInput,
  AITextPreparationStep,
  PrepareAITextInputOptions,
} from "./prepareTextInput";

export { createAITextSource } from "./textSource";
export type { AITextPassage, AITextSource } from "./textSource";
export type { AITextPreparationCheckpoint } from "./prepareTextInput";

export {
  inspectAIContext,
  streamWithAIContext,
  isAIContextRejection,
} from "./contextPolicy";
export type {
  AIContextBudget,
  AIContextCapacity,
  AIContextPolicy,
  AIContextEvent,
  AIContextRecoveryReason,
} from "./contextPolicy";

export { createAIStoredToolResultRecovery } from "./storedToolResultRecovery";

export { createAIProviderRouter } from "./providerRouter";

export { streamWithProviderFallback } from "./providerFallback";

export { isProviderError } from "./errors/providerError";
export {
  isAIProviderFailure,
  isPermanentAIProviderFailure,
  inspectWithProviderFallback,
} from "./providerFallback";
export type { AIProviderFallback } from "./providerFallback";

export {
  AIInputPreflightError,
  isAIInputPreflightError,
} from "./inputPreflight";
export type { AIInputPreflightOperation } from "./inputPreflight";
export * from "./images";
export * from "./video";
export * from "./replicate";

export { relayProvider } from "./spend";
export { providerReceipt } from "./providerReceipt";
export type { ProviderReceipt } from "./providerReceipt";
export { meterProviderStream } from "./meteredStream";
export type {
  MeteredStreamOutcome,
  MeterStreamOptions,
} from "./meteredStream";
export { inspectAIReadiness, observeAIStream } from "./diagnostics";
export {
  AI_TOOL_SCHEMA_SQL,
  createPostgresToolLedger,
  type AIToolResults,
} from "./toolLedger";
