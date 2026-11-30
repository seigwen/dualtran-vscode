/**
 * ai-client.js — the AI transport, delegated to @dualtran/core.
 *
 * The core is the same provider/dialect layer the Chrome extension and the other
 * DualTran hosts use: one client per provider family (OpenAI, Anthropic messages,
 * Google generateContent, Azure, Mistral, Groq, …), one prompt builder, one error
 * formatter. This host therefore speaks whatever the provider speaks — it is not
 * limited to OpenAI-compatible endpoints any more.
 *
 * SPEC R4 safety net: a gateway that rejects the reasoning parameter with a 400
 * gets one retry without it; every other failure surfaces as the core's message.
 */
"use strict";

const PROVIDER_REQUIRED_MESSAGE = "Choose an AI provider in settings before translating.";
const OPEN_TAG = "<译泽>";
const CLOSE_TAG = "</译泽>";

let coreLoader = () => import("dualtran");

/** Test seam: replace the core module (no network, no SDKs). */
function __setCoreLoader(loader) {
  coreLoader = loader;
}

function providerRequiredError() {
  const error = new Error(PROVIDER_REQUIRED_MESSAGE);
  error.code = "PROVIDER_REQUIRED";
  return error;
}

/**
 * The models.dev-shaped provider map the core reads to pick a dialect: it needs
 * the provider's `npm` (which AI SDK) and `api` (fallback base URL).
 */
function providerMap(catalogue) {
  const map = {};
  for (const provider of (catalogue && catalogue.providers) || []) {
    map[provider.id] = { id: provider.id, name: provider.name, api: provider.api || "", npm: provider.npm || "" };
  }
  return map;
}

/** Pull the translated text out of the `<译泽>` reply, tolerating a plain answer. */
function extractTranslation(raw) {
  const text = String(raw || "");
  const parts = [];
  const re = /<译泽[^>]*>([\s\S]*?)<\/译泽>/g;
  let match;
  while ((match = re.exec(text)) !== null) parts.push(match[1]);
  if (parts.length) return parts.join("").trim();
  // A stream truncated before the closing tag still has usable text after the opener.
  const opened = text.indexOf(OPEN_TAG);
  if (opened >= 0) {
    return text
      .slice(opened + OPEN_TAG.length)
      .replace(/<\/译泽>/g, "")
      .trim();
  }
  return text.trim();
}

function looksLikeReasoningRejection(message) {
  return /reasoning|effort|unsupported|unrecognized/i.test(String(message || ""));
}

/**
 * Translate with the user's provider. `cfg` carries provider/endpoint/model/key
 * plus the already-resolved reasoning depth and the catalogue the panel shows.
 */
async function translateWithAi(text, targetLanguage, cfg, options = {}) {
  if (!cfg || typeof cfg.provider !== "string" || !cfg.provider.trim()) throw providerRequiredError();
  if (!cfg.model || !cfg.key) throw new Error("AI mode needs a model and an API key.");

  const core = await coreLoader();
  const targetLanguageName = core.codeToLanguageNameInEnglish
    ? core.codeToLanguageNameInEnglish(targetLanguage) || targetLanguage
    : targetLanguage;
  const prompt = core.buildTranslationMessages({ content: text, targetLanguageName, hostname: "vscode" });
  const messages = [
    { role: "system", content: prompt.system },
    { role: "assistant", content: prompt.assistant },
    { role: "user", content: `${OPEN_TAG}${text}${CLOSE_TAG}` },
  ];
  const providers = providerMap(cfg.catalogue);
  const store = { getProvidersData: async () => providers };

  const run = async (reasoningDepth) => {
    let answer = "";
    const { totalChunks, streamError } = await core.streamChat({
      provider: cfg.provider,
      apiKey: cfg.key,
      model: cfg.model,
      messages,
      temperature: 0.1,
      reasoningDepth,
      extra: cfg.endpoint ? { baseURL: cfg.endpoint } : {},
      store,
      fetch: options.fetch,
      onChunk: (chunk) => {
        answer += chunk;
      },
    });
    if (streamError) {
      const formatted = core.formatAiError ? core.formatAiError(streamError).message : String(streamError && streamError.message);
      const error = new Error(formatted);
      error.reasoningRejected = looksLikeReasoningRejection(formatted);
      throw error;
    }
    if (!totalChunks) throw new Error("The provider returned an empty answer.");
    return extractTranslation(answer);
  };

  try {
    return await run(cfg.reasoning || "");
  } catch (error) {
    if (cfg.reasoning && error && error.reasoningRejected) return run("");
    throw error;
  }
}

module.exports = {
  PROVIDER_REQUIRED_MESSAGE,
  providerRequiredError,
  translateWithAi,
  extractTranslation,
  providerMap,
  __setCoreLoader,
};
