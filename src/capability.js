/**
 * capability.js — which models.dev providers this host can actually call.
 *
 * The panel must never offer a provider that the transport cannot reach: a
 * models.dev entry is usable when it publishes a concrete `api` base (the
 * OpenAI-compatible fallback can call it) or when its `npm` is one of the AI SDK
 * packages we bundle, because those SDKs carry their own default endpoint.
 * Entries that need extra credentials (azure, vertex, bedrock) stay out until
 * the panel has fields for them.
 *
 * `dialectOf()` is the same mapping the core uses (src/core/providers/…):
 * @ai-sdk/anthropic → anthropic messages, @ai-sdk/google → generateContent,
 * everything else → the OpenAI-compatible chat API.
 */
"use strict";

/** SDK packages bundled into the extension; each one knows its own API base. */
const SELF_CONTAINED_SDKS = Object.freeze([
  "@ai-sdk/openai",
  "@ai-sdk/anthropic",
  "@ai-sdk/google",
  "@ai-sdk/deepseek",
  "@ai-sdk/xai",
  "@ai-sdk/mistral",
  "@ai-sdk/cohere",
  "@ai-sdk/togetherai",
  "@ai-sdk/groq",
  "@ai-sdk/perplexity",
  "@ai-sdk/deepinfra",
]);

const SDK_SET = new Set(SELF_CONTAINED_SDKS);

const DIALECT_BY_SDK = {
  "@ai-sdk/openai": "openai",
  "@ai-sdk/anthropic": "anthropic",
  "@ai-sdk/google": "google",
  "@ai-sdk/deepseek": "openai-compatible",
  "@ai-sdk/xai": "openai-compatible",
  "@ai-sdk/mistral": "openai-compatible",
  "@ai-sdk/cohere": "openai-compatible",
  "@ai-sdk/togetherai": "openai-compatible",
  "@ai-sdk/groq": "openai-compatible",
  "@ai-sdk/perplexity": "openai-compatible",
  "@ai-sdk/deepinfra": "openai-compatible",
};

/** A base URL with a `${VAR}` template cannot be called without host context. */
function isUsableApi(api) {
  return typeof api === "string" && api.trim().length > 0 && !/\$\{[^}]+\}/.test(api);
}

/**
 * The call style for one provider, or null when the host cannot call it:
 *   • a bundled SDK wins — it brings its own endpoint and request format;
 *   • otherwise a concrete `api` base means the OpenAI-compatible client works.
 */
function dialectOf(provider) {
  const npm = provider && provider.npm;
  if (npm && DIALECT_BY_SDK[npm]) return DIALECT_BY_SDK[npm];
  if (isUsableApi(provider && provider.api)) return "openai-compatible";
  return null;
}

function isCallableProvider(provider) {
  return dialectOf(provider) !== null;
}

module.exports = { SELF_CONTAINED_SDKS, DIALECT_BY_SDK, isUsableApi, dialectOf, isCallableProvider };
