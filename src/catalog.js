/**
 * catalog.js — the provider list for hosts that only speak OpenAI-compatible HTTP.
 *
 * Two layers, the same split every DualTran surface uses:
 *   • BUILTINS  — curated ids, names and endpoints that win an id clash with models.dev;
 *   • models.dev — the long tail (200+ providers), fetched once and cached.
 *
 * Both layers land in one list, sorted by name: the picker renders what it is
 * given, so ordering here is the ordering the user sees (a `builtIn` flag
 * survives for callers that care, but never splits the list).
 *
 * models.dev's own entries for the big names carry no `api` (the SDK infers it),
 * so a built-in still pulls its *models* from the catalogue entry it aliases —
 * that is where the reasoning declarations live.
 *
 * Framework-free on purpose: the VS Code extension, the Outlook task pane, the
 * Thunderbird options page and the tests all share this file unchanged.
 */
"use strict";

const { isCallableProvider } = require("./capability");

const MODELS_DEV_URL = "https://models.dev/api.json";

/** Curated providers: id → endpoint. `dev` is the models.dev id it aliases. */
const BUILTINS = [
  { id: "openai", name: "OpenAI", dev: "openai", api: "https://api.openai.com/v1", models: ["gpt-4o-mini"] },
  { id: "anthropic", name: "Anthropic", dev: "anthropic", api: "https://api.anthropic.com/v1", models: ["claude-sonnet-4-5"] },
  { id: "google-gemini", name: "Google Gemini", dev: "google", api: "https://generativelanguage.googleapis.com/v1beta/openai", models: ["gemini-2.5-flash"] },
  { id: "deepseek", name: "DeepSeek", dev: "deepseek", api: "https://api.deepseek.com/v1", models: ["deepseek-chat"] },
  { id: "moonshot", name: "Moonshot", dev: "moonshotai", api: "https://api.moonshot.ai/v1", models: ["kimi-k2-0905-preview"] },
  { id: "zhipu", name: "Zhipu", dev: "zhipuai", api: "https://open.bigmodel.cn/api/paas/v4", models: ["glm-4.6"] },
  { id: "groq", name: "Groq", dev: "groq", api: "https://api.groq.com/openai/v1", models: ["llama-3.3-70b-versatile"] },
  { id: "mistral", name: "Mistral", dev: "mistral", api: "https://api.mistral.ai/v1", models: ["mistral-large-latest"] },
  { id: "xai", name: "xAI", dev: "grok", api: "https://api.x.ai/v1", models: ["grok-4"] },
  { id: "openrouter", name: "OpenRouter", dev: "openrouter", api: "https://openrouter.ai/api/v1", models: ["openai/gpt-4o-mini"] },
  { id: "siliconflow", name: "SiliconFlow", dev: "siliconflow", api: "https://api.siliconflow.cn/v1", models: ["deepseek-ai/DeepSeek-V3"] },
  { id: "ollama", name: "Ollama (local)", dev: "ollama", api: "http://localhost:11434/v1", models: ["llama3.2"] },
];

const LEVEL_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Effort values a model declares, in a stable order; a toggle model reports ["high"]. */
function levelsOf(model) {
  const options = Array.isArray(model && model.reasoning_options) ? model.reasoning_options : [];
  const effort = options.find((option) => option && option.type === "effort");
  if (effort && Array.isArray(effort.values)) {
    const values = effort.values.filter((value) => typeof value === "string");
    const ordered = LEVEL_ORDER.filter((level) => values.includes(level));
    // keep unknown-but-declared values rather than silently dropping them
    return ordered.concat(values.filter((value) => !LEVEL_ORDER.includes(value)));
  }
  return options.some((option) => option && option.type === "toggle") ? ["high"] : [];
}

/** The order every DualTran picker renders: alphabetical by display name, digits numeric. */
function sortByName(list) {
  return list.sort(
    (a, b) =>
      a.name.localeCompare(b.name, "en", { numeric: true, sensitivity: "base" }) ||
      String(a.id).localeCompare(String(b.id))
  );
}

/** models.dev has no order worth keeping: sort so the rendered list is readable. */
function sortModels(models) {
  return models.sort(
    (a, b) =>
      String(a.label).localeCompare(String(b.label), "en", { numeric: true, sensitivity: "base" }) ||
      String(a.id).localeCompare(String(b.id))
  );
}

/**
 * Trim models.dev's api.json down to what a dropdown needs.
 * @returns {{ providers: Array<{id,name,api,models:Array<{id,label}>}>, reasoning: Object<string, Object<string, string[]>> }}
 */
function projectCatalog(raw) {
  const providers = [];
  const modelsById = {};
  const reasoning = {};
  for (const [id, entry] of Object.entries(raw || {})) {
    if (!entry || typeof entry !== "object") continue;
    const models = [];
    const levels = {};
    for (const [modelId, model] of Object.entries(entry.models || {})) {
      models.push({ id: modelId, label: (model && model.name) || modelId });
      // every model is indexed, even with no levels, so lookups never see undefined
      levels[modelId] = levelsOf(model);
    }
    sortModels(models);
    reasoning[id] = levels;
    modelsById[id] = models;
    // Keep every entry a stored id may resolve against, but only offer the ones
    // the transport can actually call (see src/capability.js).
    if (models.length && isCallableProvider({ api: entry.api, npm: entry.npm })) {
      providers.push({ id, name: entry.name || id, api: entry.api || "", npm: entry.npm || "", models });
    }
  }
  sortByName(providers);
  return { providers, modelsById, reasoning };
}

/**
 * One list: built-ins and the catalogue interleaved, alphabetical by name.
 * A built-in keeps its curated id/endpoint and claims its models.dev twin (alias
 * twins such as moonshot ↔ moonshotai appear once); a built-in with no reachable
 * catalogue entry still ships, with its curated models.
 */
function buildProviderList(catalogue, modelsById, builtins) {
  const list = builtins || BUILTINS;
  const byId = new Map((catalogue || []).map((provider) => [provider.id, provider]));
  const fallbackModels = modelsById || {};
  const claimed = new Set(list.map((entry) => entry.dev));
  const out = list.map((entry) => {
    const dev = byId.get(entry.dev);
    // A built-in whose models.dev entry has no `api` (OpenAI, Anthropic …) still
    // gets its model list from that entry: that is where reasoning lives.
    const models = (dev && dev.models) || fallbackModels[entry.dev] || (entry.models || []).map((id) => ({ id, label: id }));
    return { id: entry.id, name: entry.name, api: entry.api, models: sortModels([...models]), builtIn: true };
  });
  for (const provider of catalogue || []) {
    if (claimed.has(provider.id)) continue;
    if (list.some((entry) => entry.id === provider.id)) continue;
    out.push({ id: provider.id, name: provider.name, api: provider.api, models: sortModels([...provider.models]), builtIn: false });
  }
  return sortByName(out);
}

/**
 * Turn the stored setting into the value to send.
 * `lowest` resolves against the model's own declarations; nothing declared means
 * no parameter at all (a toggle's only level is ON, not low).
 */
function resolveReasoning(setting, levels) {
  if (setting === "default") return "";
  if (setting !== "lowest") return setting || "";
  const values = Array.isArray(levels) ? levels : [];
  for (const level of ["none", "minimal", "low"]) {
    if (values.includes(level)) return level;
  }
  return "";
}

module.exports = { MODELS_DEV_URL, BUILTINS, LEVEL_ORDER, levelsOf, sortByName, sortModels, projectCatalog, buildProviderList, resolveReasoning };
