import { openai } from "./openai";

/**
 * Creates a provider for any OpenAI-compatible API.
 * Many providers (Google, xAI, DeepSeek, Mistral, etc.)
 * expose OpenAI-compatible chat completion endpoints.
 */
export const alibaba = (config: { apiKey: string }) =>
  openaiCompatible({
    apiKey: config.apiKey,
    baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode",
    providerName: "alibaba",
  });
export const deepseek = (config: { apiKey: string }) =>
  openaiCompatible({
    apiKey: config.apiKey,
    baseUrl: "https://api.deepseek.com",
    providerName: "deepseek",
  });
export const google = (config: { apiKey: string }) =>
  openaiCompatible({
    apiKey: config.apiKey,
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    providerName: "google",
  });
export const meta = (config: { apiKey: string }) =>
  openaiCompatible({
    apiKey: config.apiKey,
    baseUrl: "https://api.llama.com/compat/v1",
    providerName: "meta",
  });
export const mistralai = (config: { apiKey: string }) =>
  openaiCompatible({
    apiKey: config.apiKey,
    baseUrl: "https://api.mistral.ai",
    providerName: "mistral",
  });
export const moonshot = (config: { apiKey: string }) =>
  openaiCompatible({
    apiKey: config.apiKey,
    baseUrl: "https://api.moonshot.ai",
    providerName: "moonshot",
  });
export const openaiCompatible = (config: {
  apiKey?: string;
  baseUrl: string;
  tokenSource?: () => Promise<string> | string;
  /** The provider's own name. It keys the provider's circuit breaker and
   *  health, and its reasoning format; without one it shares OpenAI's. */
  providerName?: string;
}) =>
  openai({
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    providerName: config.providerName,
    tokenSource: config.tokenSource,
  });
export const xai = (config: { apiKey: string }) =>
  openaiCompatible({
    apiKey: config.apiKey,
    baseUrl: "https://api.x.ai",
    providerName: "xai",
  });
