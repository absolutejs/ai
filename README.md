# @absolutejs/ai

Standalone AI runtime and provider package extracted from AbsoluteJS.

This package currently focuses on generic AI/chat/provider functionality.
RAG remains a separate package.

## Migrating to 0.15

Classify every tool, including code-mode bridges. Use `execution: "read-only"` only when repeated reads are safe. The untrusted wrapper and code-mode bridges only accept reads. Rebuild mutating bridges as top-level tools. Never let a model choose the classification or supply a grant.

For writes, install `AI_TOOL_SCHEMA_SQL` on PostgreSQL before enabling traffic. Keep the tables and review records across restarts. Bind one ledger to the authenticated tenant and account. Supply a Reliability transaction runner and protected, durable object storage implementing `save(key, output)` and `load(key)` with exact JSON round trips, access control and encryption. Results have an 8 MiB JSON limit.

```ts
const ledger = createPostgresToolLedger({ runner, tenant, account, results });
const tools = {
  submit: {
    execution: "side-effect" as const,
    description: "Submit the approved order",
    input: orderSchema,
    ledger,
    authorize: async ({ name, input, signal }) =>
      approvals.requireExact({ tenant, account, name, input, signal }),
    handler: async (input, context) =>
      orders.submit(input, context.idempotencyKey, context.signal),
  },
} satisfies AIToolMap;
```

The host validates identity and the exact operation in a pure authorization check. Return tenant, account, a stable businessKey, a one-time authorizationId and expiresAt in Unix milliseconds. Reuse the business key across turns and restarts. Include a semantic version when changing handler meaning. Forward the ledger's stable idempotency key downstream. Paid tools still require separate Billing admission.

Use ledger.pending() to inspect uncertain operations. Fence the original worker and verify the external outcome before ledger.resolve(). Supply businessKey, reviewId, actor, reason and evidence. Use decision "confirm" with the verified result, or "no-effect" with a **fresh** grant on the next attempt. Never switch keys to bypass review. Keep business keys and review notes free of secrets. Protect and reconcile orphaned result objects before deletion. Alternative AIToolLedger implementations must enforce the same durable claims, grant consumption, output integrity and audited recovery.

The four tool loops reject conflicting batches, reuse completed calls and require a completed provider turn. Custom providers must emit done only after verified completion and honor AbortSignal. Stream limits are 16 MiB total, 4 MiB per line and 65,536 newline records. Handle sanitized failures and cancellation without retrying ambiguous work.

## AI for your app's visitors (`/app`)

`createAppAI` keeps a stranger or a bug from spending your money: the app has a
daily limit in dollars, and each person a number of messages a day. Both are
kept in the app's PostgreSQL, so they hold across restarts and servers.

```ts
import { anthropic } from "@absolutejs/ai/anthropic";
import { AppAILimitError, createAppAI } from "@absolutejs/ai/app";

const ai = createAppAI({
  connectionString: process.env.DATABASE_URL!,
  dailyDollars: 5,
  model: {
    id: "claude-haiku-5-5",
    inputDollarsPerMillion: 0.1,
    outputDollarsPerMillion: 0.5,
  },
  perPersonPerDay: 30,
  provider: anthropic({ apiKey: process.env.ANTHROPIC_API_KEY! }),
});

for await (const text of ai.stream({ messages, person: user.id })) send(text);
```

`person` is the signed-in user's id, never something the browser sent. An
`AppAILimitError` says which limit was reached, in words you can show. `answer`
gives the whole text at once, and `run` counts any other call from this package
that you make with the provider it hands you. An answer stopped halfway counts
as the most it could have cost.

`createAppImages` does the same for pictures, with a daily limit and a count of
its own:

```ts
const images = createAppImages({
  connectionString: process.env.DATABASE_URL!,
  dailyDollars: 5,
  dollarsPerPicture: 0.05,
  model: "gpt-image-2.6-flare",
  perPersonPerDay: 10,
  provider: openaiImages({ apiKey: process.env.OPENAI_API_KEY! }),
});

const { images: made } = await images.generate({ person: user.id, prompt });
```

Each picture is counted at `dollarsPerPicture`, the most one can cost. Only the
prompt, the pictures sent with it, and its shape, quality and format are passed
on, so a browser cannot choose the model or ask for several.

Both are for one app. A host that sells AI to several customers needs a
`withSpendRun` of its own.

## Validated UI cards

`createUiCards` validates each tool input with the card's `parse` function before
returning its success acknowledgement. Invalid inputs reject with
`UiCardValidationError` (including the card name). Both tool loops feed this
failure back to the model for correction; an invalid card does not count as a
successful `stopAfterTools` call. Hosts invoking handlers directly should catch
the rejection. Parsers should be pure because execution and `collect` both
validate the input.

Choice cards preserve complete questions and answers: titles and option labels
allow 600 characters, and card/option descriptions allow 2,000. These limits are
exported as `CHOICE_TITLE_MAX_CHARS`, `CHOICE_LABEL_MAX_CHARS`, and
`CHOICE_DESCRIPTION_MAX_CHARS`, and appear in `choiceCard.inputSchema`. A choice
over its text limits or eight-option limit is rejected as a whole, never silently
shortened. Option/card IDs (64 characters), badges (24), and submit labels (40)
must also fit their limits. Keep labels concise and put detail in descriptions;
renderers should wrap the full text instead of visually truncating it.

## Anthropic hosted web search

The Anthropic provider can request native hosted web search without a custom
client tool. Search blocks are replayable provider data, citations are emitted
as portable `citation` chunks, usage includes `serverToolUse`, and
`streamAIWithTools` continues `pause_turn` responses automatically.

```ts
const result = await generateAI({
  provider: anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }),
  model: "claude-sonnet-4-6",
  messages: [{ role: "user", content: "What changed today?" }],
  providerOptions: {
    anthropic: {
      serverTools: [
        {
          type: "anthropic:web_search",
          parameters: { maxUses: 3 },
        },
      ],
    },
  },
});
```

Provider traffic can cross a trusted control plane without reimplementing a
vendor protocol. `remoteProvider()` carries normalized provider parameters and
chunks over SSE, while `createProviderProxyResponse()` hosts any
`AIProviderConfig` with pre-first-token and inter-token heartbeats. Provider
callbacks and abort objects never cross the wire. The Anthropic provider also
accepts an injectable `fetch`, allowing hosts to retain egress policy, tracing,
and test transports.

## Conversation turn queues and branches

`aiChat()` serializes turns per conversation. A member may submit follow-ups
while a response is streaming: the server emits `turn_queued`, then
`turn_started` when that turn becomes active. Every framework adapter sends a
stable client message ID, and its message state exposes `isQueued` for UI.

`branch(messageId, content)` creates a new conversation through the selected
message and immediately runs `content` as the first turn on that branch. The
typed `branched` event switches the client to the new conversation.

`edit(messageId, content)` creates a new conversation through the history before
the selected user message, replaces that message with `content`, and runs it
again. The original conversation remains unchanged, matching the edit behavior
of modern AI chat interfaces without rewriting conversation history.

Custom REST/SSE hosts can use the same ordering primitive:

```ts
import { createConversationTurnQueue } from "@absolutejs/ai/client";

const queue = createConversationTurnQueue({
  execute: async (turn, { signal }) => runTurn(turn, signal),
});

queue.enqueue({ content: "First" });
queue.enqueue({ content: "Send this after the first reply" });
```

Failures stop later turns from overtaking the failed message. The host must
explicitly retry or remove it. `subscribe()` exposes immutable queue snapshots
for framework-independent UI.

## SSE event stream (`streamAIToSSE`)

`streamAIToSSE` yields `{ event, data }` SSE frames. By default `data` is
pre-rendered HTML from the renderers, and the terminal `status` event is
overloaded across completion, budget stops, and errors — a headless consumer has
to sniff `ai-usage` vs `ai-error` out of the HTML to tell them apart.

Pass `structuredEvents: true` to get typed, machine-readable frames instead: each
`data` is JSON (parse it), and the overloaded terminal splits into three distinct
event names:

| event      | when                    | `JSON.parse(data)`                                          |
| ---------- | ----------------------- | ----------------------------------------------------------- |
| `content`  | text delta              | `{ delta, full }`                                           |
| `thinking` | reasoning delta         | `{ text }` (accumulated)                                    |
| `tools`    | one per tool transition | `{ name, status: "running" \| "complete", input, result? }` |
| `images`   | generated image         | `{ data, format, revisedPrompt? }`                          |
| `complete` | normal completion       | `{ usage, durationMs, model }`                              |
| `stopped`  | ceiling / limit / abort | `{ reason, detail }`                                        |
| `error`    | thrown / lookup error   | `{ message }`                                               |
| `ping`     | heartbeat keepalive     | `""` (unchanged)                                            |

`stopped.reason` is one of `"max_total_tokens" | "max_duration_ms" | "max_tokens"
| "max_turns" | "aborted"`. Exactly one terminal (`complete` / `stopped` /
`error`) fires on every path — including an externally aborted loop, which now
emits `stopped` with `reason: "aborted"` rather than masquerading as a
completion. Payload types are exported (`AISSECompletePayload`,
`AISSEStoppedPayload`, `AISSEErrorPayload`, `AISSEContentPayload`, …).

The default (HTML) path is unchanged for the built-in HTMX/default UI, except an
abort now renders the (previously unused) `canceled` renderer instead of a
misleading usage chip.

## OpenRouter

`@absolutejs/ai/openrouter` uses the shared provider contract and
OpenAI-compatible stream parser while adding OpenRouter-specific routing,
attribution, cost metadata, and local model-policy enforcement.

```ts
import { openrouter } from "@absolutejs/ai/openrouter";

const provider = openrouter({
  apiKey: process.env.OPENROUTER_API_KEY,
  appName: "My AbsoluteJS App",
  appUrl: "https://example.com",
  // Exact IDs and namespace wildcards are supported. A disallowed model fails
  // locally before any request reaches OpenRouter.
  allowedModels: ["anthropic/*", "google/*", "mistralai/*", "openai/*"],
  // This becomes provider.only, so OpenRouter cannot select another inference
  // provider during fallback.
  allowedProviders: ["anthropic", "google-vertex", "mistral", "openai"],
  routing: {
    dataCollection: "deny",
    maxPrice: { prompt: 3, completion: 15 },
    requireParameters: true,
    sort: "price",
    zdr: true,
  },
});
```

The adapter intentionally has no built-in geopolitical model list. Omitting
`allowedModels` exposes the full OpenRouter catalog; applications that need a
restricted catalog can define their own `allowedModels` and `allowedProviders`
policy. Auto Router is fully supported with `openrouter/auto` (or
`openrouter/auto-beta`), a sticky `sessionId`, and its typed plugin controls:

```ts
const provider = openrouter({
  apiKey: process.env.OPENROUTER_API_KEY,
  // Omit this for unrestricted access to every OpenRouter model.
  allowedModels: ["openrouter/auto", "anthropic/*", "openai/*"],
  requestOptions: {
    sessionId: conversationId,
    plugins: [
      {
        id: "auto-router",
        cost_tier: "low",
        allowed_models: ["anthropic/*", "openai/*"],
      },
    ],
  },
});
```

Under a strict policy, Auto Router's `allowed_models` is checked locally along
with fallback, Fusion, advisor, subagent, and other indirectly selected models.

Provider usage callbacks include OpenRouter's reported `costCredits`,
`upstreamInferenceCostCredits`, cache-read/write token counts, and reasoning
tokens when those fields are present in the final streaming usage message.
Hosted-tool counters are exposed as `serverToolUse`.

OpenRouter-specific features are available per request without weakening the
portable provider contract:

```ts
await generateAI({
  provider,
  model: "anthropic/claude-sonnet-4.6",
  messages,
  providerOptions: {
    openrouter: {
      fallbackModels: ["openai/gpt-5.2"],
      sessionId: conversationId, // sticky routing improves prompt-cache hits
      serviceTier: "flex", // cheaper, slower capacity when available
      responseCache: { enabled: true, ttlSeconds: 300 },
      trace: { trace_id: workflowId, generation_name: "support-answer" },
      serverTools: [
        { type: "openrouter:web_search", parameters: { max_results: 3 } },
      ],
      maxToolCalls: 5,
      stopServerToolsWhen: [{ type: "max_cost", value: 0.02 }],
    },
  },
});
```

Other typed request options include presets, plugins, per-call provider routing,
message transforms, native reasoning controls, prompt and response caching,
text-plus-audio output, verbosity, user attribution, and an `extraBody` escape
hatch for new OpenRouter parameters. The escape hatch cannot replace models,
fallbacks, providers, presets, messages, plugins, or tools; those fields use
policy-aware typed options instead. Advisor, Fusion, Shell, Subagent, model
search, web search/fetch, image generation, Datetime, and Apply Patch server
tools have typed wire parameters and documented range checks. OpenRouter's old
`web` plugin is deprecated; use `openrouter:web_search` instead.

URL images and PDFs, base64 audio, and URL/base64 video inputs use the ordinary
AbsoluteJS content-block contract. URL citations are emitted as `citation`
chunks. The final `done` chunk includes the generation ID, resolved model,
selected inference provider, service tier, cache headers, and OpenRouter router
metadata when reported.

### OpenRouter platform client

`createOpenRouterClient()` covers model/provider discovery, embeddings,
reranking, streamed and non-streamed image generation, reusable files,
Responses, speech, typed transcription, video jobs and downloads, beta batches,
presets, workspaces and budgets, activity/analytics, task classifications,
credits, key metadata, and generation content. It also exports
`verifyOpenRouterWebhookSignature()` for video completion webhooks. Its typed
operations enforce the same model allowlist. `request()` and `requestRaw()` are
forward-compatible access to new or administrative OpenRouter endpoints.
User-filtered model discovery and ZDR endpoint previews honor the local model
policy, so catalog UIs cannot accidentally reintroduce filtered models.

```ts
import { createOpenRouterClient } from "@absolutejs/ai/openrouter";

const openrouterClient = createOpenRouterClient({
  apiKey: process.env.OPENROUTER_API_KEY,
  allowedModels: ["anthropic/*", "google/*", "mistralai/*", "openai/*"],
});

const models = await openrouterClient.listModels({
  output_modalities: "all",
  sort: "pricing-low-to-high",
});
const embedding = await openrouterClient.createEmbedding({
  model: "openai/text-embedding-3-small",
  input: "AbsoluteJS supports OpenRouter",
});
const reranked = await openrouterClient.rerank({
  model: "openai/text-embedding-3-small",
  query: "cost controls",
  documents: ["response caching", "CSS layout"],
});

// Response healing is documented for non-streaming structured responses.
const healed = await openrouterClient.chat({
  model: "anthropic/claude-sonnet-4.6",
  messages: [{ role: "user", content: "Return a JSON object" }],
  response_format: { type: "json_object" },
  plugins: [{ id: "response-healing" }],
});

const batch = await openrouterClient.createBatch({
  endpoint: "/v1/chat/completions",
  model: "anthropic/claude-sonnet-4.6",
  requests: [
    { custom_id: "one", body: { messages: [{ role: "user", content: "Hi" }] } },
  ],
});
const completed = await openrouterClient.waitForBatch(batch.id, {
  signal: abortController.signal,
  timeoutMs: 60_000,
});
```

Batch traffic uses OpenRouter's separate `/api/beta/batches` API and returns
inline typed results. `estimateOpenRouterModelCost()` calculates prompt,
completion, request, image, web-search, reasoning, and cache costs directly from
model-discovery pricing fields.

OAuth helpers cover S256 PKCE, web and headless authorization URLs, code
exchange, authenticated code creation, and user key deep-links:

```ts
const pkce = await generateOpenRouterPKCE();
const authorizationUrl = createOpenRouterAuthorizationUrl({
  callbackUrl: "https://example.com/openrouter/callback",
  codeChallenge: pkce.codeChallenge,
  codeChallengeMethod: pkce.codeChallengeMethod,
});

const { key } = await exchangeOpenRouterAuthCode({
  code,
  code_verifier: pkce.codeVerifier,
  code_challenge_method: pkce.codeChallengeMethod,
});
```

### Complete OpenRouter management SDK

The inference adapter stays small and policy-aware. The separate
`@absolutejs/ai/openrouter/sdk` entry point configures and exposes OpenRouter's
official OpenAPI-generated TypeScript SDK for the complete administrative and
data surface:

```ts
import { createOpenRouterSDK } from "@absolutejs/ai/openrouter/sdk";

const openrouterAdmin = createOpenRouterSDK({
  tokenSource: getRotatingManagementKey,
  appName: "My AbsoluteJS App",
  appUrl: "https://example.com",
  timeoutMs: 15_000,
  retryConfig: { strategy: "backoff" },
});

const keys = await openrouterAdmin.apiKeys.list();
const guardrails = await openrouterAdmin.guardrails.list();
const embeddingModels = await openrouterAdmin.embeddings.listModels();
```

This entry point includes API-key management, BYOK, guardrails and assignments,
observability destinations, organizations, SCIM, workspaces, public datasets,
benchmarks, typed pagination, retries, per-call timeouts, and abort signals. It
tracks compatible patch releases of OpenRouter's generated SDK so new OpenAPI
fields do not depend on a handwritten AbsoluteJS type update. Normal
`@absolutejs/ai/openrouter` imports do not load this management surface.

For a strict model-origin policy, also assign an OpenRouter key/workspace
guardrail with the same model allowlist. Provider allowlists restrict where a
model runs; they do not identify who developed it. Presets and router aliases
must be explicitly allowed, because their resolved model is controlled outside
the request. The raw client is intentionally unopinionated and should be limited
to trusted server-side administration code. OpenRouter currently documents
reporting generation feedback through Chatroom and Logs, not through a public
feedback API, so AbsoluteJS exposes generation IDs/content without inventing an
unstable endpoint.

Use `openrouterResponses(config)` when an AbsoluteJS agent should stream through
OpenRouter's stateless Responses API, or `openrouterMessages(config)` for the
native Anthropic Messages protocol. Both accept the same model/provider policies
and `providerOptions.openrouter` controls, including replayable hosted-tool data.

### Model capacity and long text

Use `inspectAIInput(provider, params)` to count the complete request, including
instructions and tools, and reserve room for the requested reply. The result
includes `inputTokens`, `availableInputTokens`, model `limits`, and `fits`.
There is no package-wide character limit or character-to-token estimate.

For text conversations, `prepareAITextInput(provider, params, options)` returns
`{ params, compacted, sectionsProcessed }`. Requests that fit pass through
unchanged. Oversized text is read in counted sections into rolling notes; the
final request is counted again before being returned. Summaries can lose detail,
so persist the original source first and retain it for download and resume.

Section sizing uses bounded tokenizer checks to fill available context more
closely before generating notes. This reduces repeated note generation when
halving alone would leave sections underfilled. Every generated section still
passes the provider's token count and capacity checks; no character-to-token
ratio is assumed. Existing checkpoints remain resumable.

Use `preparationModel` to select a different model on the same provider for
reading source sections into notes. Its own token capacity is checked; the
returned final request keeps the original model and output budget. Changing
this option invalidates saved notes. The default uses the original model.
Evaluate factual coverage and original-source evidence with your workload
before choosing a cheaper preparation model. Usage callbacks still report each
preparation call, and provider instrumentation sees its actual model.

```ts
import { prepareAITextInput } from "@absolutejs/ai";

// Save original messages before preparation. This may make additional model calls.
const prepared = await prepareAITextInput(provider, params, {
  onProgress: ({ processedCharacters, totalCharacters }) => {
    reportProgress(processedCharacters, totalCharacters);
  },
  onUsage: (usage) => recordSectionUsage(usage),
});
for await (const chunk of provider.stream(prepared.params)) {
  // Render the reply and record its usage as usual.
}
```

When compacted requests need extra retrieval tools or different instructions,
pass them as `options.compactedContext` (`systemPrompt` and/or `tools`). These
replace the corresponding fields only on the compacted path. Preparation checks
that final context before reading the source and budgets the notes against it;
send the returned `params` without adding uncounted tools afterward. Changing the
compacted context invalidates a saved preparation checkpoint. Already-fitting
requests retain their original tools and instructions.

Anthropic and Gemini retrieve native model metadata and count using their native
APIs. OpenAI uses its input-token counting API and an exact, documented model
catalog because its model-list API does not expose context limits. OpenAI
providers accept `modelLimits` for additional model IDs or compatible endpoints.
Unknown models/providers fail with `AIInputError` (`capacity_unavailable`) rather
than guessing. Custom providers can implement the optional `inputCapacity`
capability. Existing `stream` calls remain unchanged.

Anthropic cannot pre-count hosted web search, web fetch, code execution or tool
search definitions. The adapter omits only those definitions (and dependent tool
choice) from the counting request, preserving system text, messages and client
tools. `inspectAIInput(...).inputTokenScope` is `"caller-input"` in this case,
and `"request"` otherwise; provider routers preserve the scope. `fits` describes
the counted scope, not a guarantee that future hosted results fit. Generation
still sends the complete hosted-tool configuration, and Anthropic validates the
full request and reports actual usage. No guessed overhead or paid probe is used.
Custom providers can expose `inputCapacity.countScope(params)` without changing
the numeric `countTokens` contract. See the [Anthropic counting limitations](https://platform.claude.com/docs/en/build-with-claude/token-counting).

Automatic preparation supports text-only history. It rejects oversized tool or
multimodal histories rather than flattening them. Handle preparation errors in
the UI while preserving the original input; expose retry without clearing the
conversation. File upload/storage limits are application transport limits and
should be reported separately from model capacity.

#### Keep originals useful after compaction

`createAITextSource(messages)` builds a session-scoped, read-only source index.
Its `tools` map exposes `search_text_source` and `read_text_source` for use with
`streamAIWithTools`. Search returns bounded **verbatim** passages with stable
message IDs and character offsets; read can retrieve adjoining passages. This
is lexical search, so ask the model to try alternate terms and never treat no
matches as proof a fact is absent. Keep originals persisted and rebuild the
index on resume. The index performs no model calls or external network access.

Attach these tools when using compacted notes, and instruct the model to verify
numbers, dates, exceptions, and corrections in the originals before finalizing.
Never make the rolling summary the only accessible copy of a large document.

`prepareAITextInput` accepts a server-owned `checkpoint` and calls
`onCheckpoint` after each completed section. Store that checkpoint for retries;
its model/task and original-prefix fingerprints must match before it is reused.
Edited input or changed instructions invalidate it. Original text remains the
source of truth. Do not accept checkpoints or generated notes from a client.

`streamAIWithTools({ validateInput: true, ... })` checks every model request,
including accumulated tool results, before sending it. It also rejects streams
that end without a completion marker. `stopAfterTools: ["finish"]` stops after a
named tool succeeds, avoiding an extra generation or later tool side effects
when the application is ready to validate and persist a result.

For a bounded live regression against the intake model, set `ANTHROPIC_API_KEY`
and run `bun scripts/eval-text-source.ts`. It uses synthetic text, simulates a
small context, and verifies that original-source lookups recover later budget
and deadline corrections omitted from the notes. It makes real, billed model
calls; the ordinary test suite uses deterministic local providers instead.

For durable workers, `prepareAITextInputStep(provider, params, options)` processes
at most one source section and returns either `{ status: "pending", checkpoint }`
or `{ status: "ready", prepared }`. Persist originals and the exact request,
save the checkpoint under the current job attempt, and enqueue another step when
pending. The final continuation validates the assembled request without another
model call. A pending checkpoint is not a completed model input. Persistence
errors propagate before a step reports success; the caller owns atomic scheduling,
retry limits and attempt fencing. `prepareAITextInput` retains its existing
all-sections convenience behavior.

### Automatic context policy (next breaking release)

High-level generation, structured-output, streaming and chat-plugin entry points
now validate every final model request automatically, including requests after
local tools and structured-output repair. The provider owns model metadata and
counting; unknown models or providers without that capability raise
`AIInputError` with `code: "capacity_unavailable"`. A character count is never
used as a model limit. Counting can require an additional provider API request.

The shared `contextPolicy` reserves the provider's effective output budget, plus
1% of available input (capped at 2,048 tokens) for counting margin and, when local
tools are enabled, 10% (capped at 8,192 tokens) for tool-result growth. These are
configurable working-budget defaults, not claimed model limits or quality-optimal
settings. `workingInputTokens` can set a lower application target.
`prepareAITextInput` and `prepareAITextInputStep` use the same budgets through
`contextBudget`, so preparation does not fill headroom reserved by generation.

```ts
const contextPolicy = {
  workingInputTokens: 80_000,
  // Only tools backed by immutable, authorized saved originals:
  recover: createAIStoredToolResultRecovery([
    "search_text_source",
    "read_text_source",
  ]),
};
const result = await generateAIWithTools({
  provider,
  model,
  messages,
  tools,
  contextPolicy,
});
```

The saved-source recovery helper replaces only older lookup results with explicit
reread instructions. It keeps the newest lookup, source-call arguments and every
other tool result. It never deletes originals, runs tools, invents a summary or
truncates the newest passage. Callers must ensure listed tools can reread the same
immutable versions. If this cannot fit the budget, `input_too_large` is returned.
This helper is not appropriate for unsaved or changing external results.

A custom `recover({params, capacity, reason})` may instead return compacted or
retrieved messages after saving originals. It runs at most once per model turn,
receives an isolated snapshot, and must actually reduce token usage and fit the
working budget. Tool calls/results must keep their IDs and grouping; signed
thinking, media, provider data and system messages cannot change. The recovered
history is retained across later tool turns. Recovery never reexecutes a tool.
A second rejection, unsupported error, or error after any emitted chunk propagates
without a capacity retry. Recognized provider rejection formats are deliberately
narrow; other adapters may supply `inputCapacity.isContextError`.

Migration: supply provider capacity support, or explicitly use
`contextPolicy: false` to retain raw behavior. Direct `provider.stream(params)`
remains the raw seam. The old `streamAIWithTools.validateInput` flag is deprecated;
its explicit `false` remains an opt-out unless `contextPolicy` is supplied.
`contextPolicy` also passes through `aiChat` and the compatible RAG chat plugin.
Applications should surface typed failures with saved-input retry UI. These
changes do not guarantee detection of every provider-side accounting discrepancy
or provide exactly-once external execution after a process crash.

### Models from different providers

`createAIProviderRouter` routes exact model IDs for generation, token counting and
capacity checks. It snapshots the route map and fails explicitly for unknown
models or a route without counting support. It does not choose a model or add a
fallback. For example, preparation and final answering can use different vendors:

```ts
const provider = createAIProviderRouter({
  "claude-haiku-4-5-20251001": anthropicProvider,
  "gpt-5.6-luna": openaiResponsesProvider,
});
```

`streamAIWithTools` includes each completed turn's provider response `metadata`
on its `turn` event. Price that turn using the returned `serviceTier`, when
available, rather than assuming that the requested processing tier was served.

## Model capability metadata

`@absolutejs/ai/models` is a browser-safe, dependency-free catalog.
Use `getModelMetadata(provider, id)` and `modelCapabilities(metadata)` to build
model selectors. Metadata separates input modalities, output modalities, and
provider features, with source URLs and a review date. Unknown IDs return
`undefined`; absence of a badge is not evidence of unsupported functionality.

These are provider capabilities, not application enablement or account entitlement.
Consumers must separately explain whether attachments, hosted search, structured
output, and media generation are enabled in their UI and endpoint. Context windows
are documented provider limits, not a substitute for runtime token budgeting.
Regional features are omitted when they are not consistently supported.

`@absolutejs/ai/research` separates an injected `SearchProvider` from evidence-only synthesis. It returns sources, findings, searches, limitations and explicit availability, and excludes invented source references/quotes. Quotation checks establish provenance; they are not a substitute for claim entailment or entity review. Hosts can set `maxRetries: 0` on one-shot or stream requests when they own attempt accounting, and independently bound `maxRepairAttempts` and disable context recovery.

### Interrupted streams and usage

Provider streams can emit `usage_update` chunks before `done`. Each carries a
provider-reported cumulative snapshot: replace the previous snapshot for that
attempt; never sum snapshots. `final: true` means the provider reported complete
usage. An absent or false `final` means partial evidence, not a final bill.
Anthropic exposes message-start and message-delta usage; OpenAI Chat exposes its
usage chunk, and Responses preserves usage even on incomplete responses.

Persist snapshots while consuming the stream. Cancellation or transport failure
can prevent `done`, and no adapter can reconstruct usage the provider never sent.
`onUsage` still reports only complete usage, once per instrumented stream. Keep
credit reservations separate from charges and reconcile unknown outcomes in the
host application. The package does not invent token counts or decide billing policy.

### Typed forms and background work

Form fields support `valueType` (`string`, `number`, `integer`, `boolean`). For a
numeric dropdown use `type: "select", options: ["3", "10"], valueType: "integer"`.
All hosts should call `prepareFormSubmission(form, values)` before invoking the
bound tool: it returns typed input or field errors without discarding answers.
The host must still validate the complete tool schema and apply authorization.
Legacy dropdowns retain string values; migrate numeric fields explicitly.

`BackgroundWorkCard` and `backgroundWorkNextAction` provide framework-neutral
progress/CTA semantics. A funding pause offers Add credits; only confirmed
funding changes it to Continue research. Completed work offers View results;
uncertain work offers Check status, never replay. The host persists the work ID,
polls or subscribes to actual progress, and binds actions to authenticated routes.

`streamWithProviderFallback` accepts approved model IDs, an individually metered `stream(model)` callback, and an optional `onFallback` hook. It never restarts after a chunk or caller cancellation. `ProviderError.billingUnavailable` identifies provider billing failures; `notSent` identifies requests blocked locally. Billing suppression is scoped to the configured provider instance, with a five-minute probe interval.

### Recovery across approved providers

Set `contextPolicy.providerFallback` on generation helpers and
`providerFallback` on `prepareAITextInput` / `prepareAITextInputStep` to cover
both token-capacity checks and generation. `models` accepts an array or a
function of the current model; the requested model runs first. Use a provider
router containing every approved model. Each alternate validates its own input
capacity. Optional `onFallback({ from, to, error })` reports the switch.

Recovery stops after any output chunk, including tool/usage chunks, and never
replays cancellation or accounting/application errors. Completed document
sections retain validated checkpoints across provider switches. Finite-key
OpenAI record schemas are translated to optional named properties without
removing value constraints. `isProviderError` works across package entrypoints;
`isPermanentAIProviderFailure` classifies terminal provider/preflight failures
for job runners. Callers own retry budgets, funding, and model approval.

### Keep tool presentation data out of model context

A rich tool result can return `{ text, modelText, images }`. Every agent loop uses
`modelText` when provided, while UI events and `onToolUse` retain `text`. Images
remain available to the model. Use a compact, factual outcome with blockers and
retrieval IDs in `modelText`; keep full evidence in authorized storage and provide
a read tool for exact quotations. This is explicit projection, not automatic
truncation. Plain strings and results without `modelText` preserve their contents.
Untrusted-tool hardening applies to both representations.

## Doctor

Run `absolute doctor --ai --production` (Doctor 0.24, AbsoluteJS beta.541) for an offline review of direct factory calls. Doctor checks required key or token callback inputs, literal URLs and missing environment bindings. No app import or provider request is required. Dynamic configuration still needs runtime verification.

To check a representative request, explicitly run this inside the trusted app with a provider or model router, the raw provider stream parameters and your approved recovery policy.

```ts
import { inspectAIReadiness } from "@absolutejs/ai";

const report = await inspectAIReadiness(provider, params, { recovery });
await Bun.write("ai.json", JSON.stringify(report));
```

Run `absolute doctor --ai --evidence ai.json` within one minute. Preflight may send the request to each provider's token counter and limits API. Use synthetic input and approved routes. No generation or tool execution is requested. The default deadline is 15 seconds (maximum 45 seconds). At most 16 distinct models are checked in fallback order. Processing stops at the first failure. Providers must support input capacity. Caller-only counts produce a warning because hosted contributions are unknown. Tool checks cover names, required properties, strict preparation and tool choice. Provider acceptance still depends on the actual request.

To observe generation, use `observeAIStream(options, record)` wherever you would call `streamWithProviderFallback(options)`. Consume the stream normally. It uses that same fallback implementation and makes no extra request. The callback gets a compact stream report with attempts, duration and outcome. Persist it privately, await your write separately and pass that JSON to the same command. A completed stream requires a done chunk and full consumption. Early return and errors are reported even after partial output. Reports exclude model names, prompts, chunks, provider errors and credentials. Local evidence is operator-supplied.

## Health checks

`@absolutejs/ai/health` gives `@absolutejs/health` described checks for the
AI parts of an app. There is nothing to wire: every provider request,
retry, fallback, status-page read, streamed turn, chat-store call and image
or video generation is recorded as it happens, whichever entry point the
provider came from.

```ts
import { createHealthChecker, healthPlugin } from "@absolutejs/health";
import { createAIHealthChecks } from "@absolutejs/ai/health";

const checker = createHealthChecker({
  checks: createAIHealthChecks({ group: "Assistant" }),
});
app.use(await healthPlugin({ checker }));
```

A process that has not called a provider yet passes; a check fails on what
happened.

| Check                   | Audience | When it fails                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ai_providers`          | public   | a provider the app calls refuses the key (401), lacks permission (403), does not have the model (404) or the account is out of credit, at once and until a request works; its status page reports it down; or its breaker opened. Any failed request warns. A provider the app falls back from, or one listed in `backupProviders`, warns instead. The app's own malformed or oversized request never counts |
| `ai_status_pages`       | team     | `startProviderStatusMonitor` stopped reading (3 missed polls); a status page that cannot be read warns                                                                                                                                                                                                                                                                                                       |
| `ai_turns`              | team     | 3 streamed turns in a row failed for reasons other than the provider (a tool or hook that threw); an `onFinish` that throws warns                                                                                                                                                                                                                                                                            |
| `ai_conversation_store` | public   | the `aiChat` plugin's store failed 3 calls in a row                                                                                                                                                                                                                                                                                                                                                          |
| `ai_media`              | public   | an image or video provider refuses the key or credit, or failed 3 in a row. Prompts the provider refuses do not count                                                                                                                                                                                                                                                                                        |

Options: `title`, `group`, `windowMs` (default 5 min), `failAfter` (default
3), `graceMs` (default 2 min: a failing check passes while the app starts,
with `observed.wouldBe`), `backupProviders`, and `describe` to change any
check's title, impact, audience or summary. `clearAIHealthLog()` and
`resetProviderHealth()` start clean, for tests or a process hosting several
apps.

Provider health is per process and shared by every entry point:
`getProviderHealth` and `startProviderStatusMonitor` from `@absolutejs/ai`
see and govern a provider imported from `@absolutejs/ai/anthropic`.

## Migrating to 0.13

Every server request requires [Billing 0.28 spend admission](https://github.com/absolutejs/billing/blob/main/docs/spend.md). Install the same Billing version in the host. Wrap the entire operation, including context preparation, fallback, tools, stream iteration and media completion in one `withSpendRun`. Register chargeable tool callbacks with `paidTool`. Prefer the context router for built-in providers. The low-level fallback callback is itself a chargeable boundary. Bind the exact payload at the gateway, including inputs captured by custom callbacks. Reject routes that cannot enforce a single-use maximum or independently prove actual cost.

Only confirmed no-effect failures can retry. On review, stop the worker, reconcile every outstanding permit and issue a new authorization for further work. Token estimates and generated content cannot settle spend. For offline fixtures explicitly use `withZeroCostSpend` with a synthetic allowlist. Never ship the test preload in an application.

## Migrating to 0.14

`meterProviderStream(provider, settle)` measures every stream once, however it ends, and calls `settle` before the stream closes. A finished answer is the provider's own bill. An answer the reader stopped never gets one, so its usage comes from the provider's last report and from what was received, with `estimated: true`. Anthropic's report at the start of an answer counts one output token; billing from that charges almost nothing for a long answer. Price the usage with `@absolutejs/billing/model-cost`.

To wrap a provider (log it, rewrite its failures), use `relayProvider(provider, stream)`. Its request is still approved once. Spreading a provider and replacing `stream` has it approved twice.

A proxied failure reaches the reader as a fixed sentence. Pass `publicMessage(error)` to `createProviderProxyResponse` to say something more useful in your own words; `remoteProvider` then raises it as the error's message. Never return the provider's own text.

A host can also refuse before an answer starts, because credit ran out for example. Answer with the failing status and `{ "public": true, "message": "…", "type": "credits_exhausted" }`. `remoteProvider` and `remoteImageProvider` raise that message, `type` and `status`. Without `public: true` only the status is kept.

In `lookup`, `providerReceipt(permit)` is what the provider itself reported for that request: `{ outcome: "fulfilled", usage }`, or `{ outcome: "rejected" }` when it refused before producing anything, so a retry can go ahead. It is null when the answer was stopped halfway or the connection was lost. Pair it with Billing's `withoutEvidence: "charge-maximum"`. The receipt arrives over HTTPS with the answer; it is not a separate enquiry to the provider.

For paid images and video that outlive HTTP requests, enqueue through AI Gateway 0.6 with an approved host adapter. A direct generation is scoped to the caller. Record the prediction ID in an awaited onUpdate callback. Retry retrieval of that ID after a download failure. Never resubmit to recover a file. Replicate run deadlines now also set Cancel-After (minimum five seconds). Cancellation errors propagate. Resume checks current provider state. Cancellation alone cannot establish zero spend.

Use inline bytes for host-read image inputs. Provider-side references still go directly to the selected model, so authorize any such references before sending. Only Replicate delivery HTTPS URLs and supported inline data can be downloaded. The client rejects redirects and caps streamed downloads at 8 MiB per image or 32 MiB for one video. Request at most four images. Requested video duration is no longer reported as measured output. Built-in composite image operations no longer retry transient failures as a unit.

AI 0.15.2 shares its PostgreSQL implementation with Reliability 0.2.3. Existing grants and results remain valid. Keep existing tables and protected storage. Return plain JSON values without undefined fields.
