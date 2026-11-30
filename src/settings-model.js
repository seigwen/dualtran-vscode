/**
 * settings-model.js — the data behind the DualTran settings panel.
 *
 * One source of truth: the webview renders exactly these rows, the unit tests
 * assert them, and `npm run conformance` projects them into the payload SPEC
 * 2.1 validates. Nothing here imports `vscode`, so all three can share it.
 *
 * Product rules encoded here (SPEC 2.1 R2–R4):
 *   • provider = built-ins ∪ models.dev, one alphabetical list, no divider;
 *     the empty state is a disabled placeholder that is not an option;
 *   • model = that provider's models, alphabetical, the current value appended
 *     when the catalogue no longer lists it, custom id as the last row;
 *   • endpoint follows the provider when it was empty or still an autofill;
 *   • reasoning defaults to the `lowest` sentinel and is disabled while no
 *     provider is chosen.
 */
"use strict";

const { buildProviderList, BUILTINS, resolveReasoning } = require("./catalog");

const CUSTOM_MODEL = "__custom_model__";
const AI_DEFAULTS = { provider: "", endpoint: "", model: "", reasoning: "lowest" };

// The labels of the reasoning select. `lowest`/`default` are sentinels, the rest
// are the levels a model may declare.
const REASONING_LEVELS = ["lowest", "default", "none", "minimal", "low", "medium", "high", "xhigh", "max"];

const BUILTINS_BY_ID = BUILTINS.reduce((acc, entry) => {
  acc[entry.id] = entry;
  return acc;
}, {});

/** models.dev id behind a built-in alias (google-gemini → google). */
function devIdFor(providerId) {
  const builtIn = BUILTINS_BY_ID[providerId];
  return builtIn ? builtIn.dev : providerId;
}

/**
 * The provider's display name and endpoints for a stored id. The curated list
 * knows every id without a network round-trip; a models.dev-only id still ends
 * in the same shape, with the catalogue's own name/api and model list.
 */
function resolveProvider(providerId, catalogue) {
  const id = typeof providerId === "string" ? providerId.trim() : "";
  const list = buildProviderList(catalogue && catalogue.providers, catalogue && catalogue.modelsById);
  const known = list.find((provider) => provider.id === id);
  if (known) return { ...known, models: known.models.map((model) => ({ ...model })) };
  const dev = ((catalogue && catalogue.providers) || []).find((provider) => provider.id === id);
  const models = ((catalogue && catalogue.modelsById && catalogue.modelsById[devIdFor(id)]) || []).map((model) => ({ ...model }));
  return {
    id,
    name: dev ? dev.name : id,
    api: (dev && dev.api) || providerApi(id, catalogue),
    models,
    builtIn: false,
  };
}

/**
 * The base URL a provider's endpoint is filled with. A models.dev provider
 * carries its own `api`; a curated provider that does not (id aliasing a
 * models.dev entry without `api`, e.g. OpenAI) uses the curated endpoint from
 * src/catalog.js. No catalogue at all still yields the curated endpoint.
 */
function providerApi(providerId, catalogue) {
  const id = typeof providerId === "string" ? providerId.trim() : "";
  if (!id) return "";
  const catalogueApi = ((catalogue && catalogue.providers) || []).find((provider) => provider.id === id)?.api;
  if (catalogueApi) return catalogueApi;
  const builtIn = BUILTINS_BY_ID[id];
  if (builtIn) return builtIn.api;
  const dev = ((catalogue && catalogue.providers) || []).find((provider) => provider.id === devIdFor(id));
  return (dev && dev.api) || "";
}

/** Every provider the panel offers, one alphabetical list. */
function providerRows(catalogue) {
  return buildProviderList(catalogue && catalogue.providers, catalogue && catalogue.modelsById).map((provider) => ({
    value: provider.id,
    label: provider.name,
    detail: provider.api || "",
    source: provider.builtIn ? "built-in" : "models.dev",
    models: provider.models.map((model) => ({ value: model.id, label: model.label })),
  }));
}

/**
 * The model rows of one provider. The stored value is kept even when the
 * catalogue dropped it (appended, so the select can still show it), and the
 * custom-id row is always last.
 */
function modelRows(catalogue, providerId, currentModel, labels) {
  const current = typeof currentModel === "string" ? currentModel.trim() : "";
  if (!providerId) {
    return {
      disabled: true,
      selected: "",
      placeholder: (labels && labels.providerRequired) || "Select a provider first",
      options: [],
      custom: { value: CUSTOM_MODEL, label: (labels && labels.customModel) || "Custom model…" },
    };
  }
  const provider = providerRows(catalogue).find((row) => row.value === providerId);
  const options = provider ? provider.models.map((model) => ({ ...model })) : [];
  if (current && !options.some((model) => model.value === current)) {
    options.push({ value: current, label: current });
  }
  return {
    disabled: false,
    selected: current,
    placeholder: (labels && labels.modelPlaceholder) || "Choose a model",
    options,
    custom: { value: CUSTOM_MODEL, label: (labels && labels.customModel) || "Custom model…" },
  };
}

/**
 * The endpoint after a provider switch (SPEC R3): a value that is empty or is
 * exactly the previous provider's API base is an autofill and follows the new
 * provider; anything the user typed is returned untouched.
 */
function endpointAfterProviderChange({ previousProvider, endpoint, nextProvider, catalogue }) {
  const stored = String(endpoint || "").trim();
  if (!stored) return providerApi(nextProvider, catalogue);
  if (stored === providerApi(previousProvider, catalogue)) return providerApi(nextProvider, catalogue);
  return endpoint;
}

/**
 * The whole settings surface. `labels` carries the localized chrome strings
 * (the extension passes l10n.t results); provider and model names are data.
 */
function buildSettingsModel({ catalogue, ai, language, labels }) {
  const current = { ...AI_DEFAULTS, ...(ai || {}) };
  const providerId = String(current.provider || "").trim();
  const rows = providerRows(catalogue);
  const models = modelRows(catalogue, providerId, current.model, labels);
  const reasoning = {
    control: "select",
    disabled: !providerId,
    current: current.reasoning || "lowest",
    default: "lowest",
    options: REASONING_LEVELS.map((level) => ({
      value: level,
      label: (labels && labels.reasoning && labels.reasoning[level]) || level,
    })),
  };

  return {
    engine: {
      control: "select",
      current: current.engine || "google",
      options: [
        { value: "google", label: (labels && labels.engineGoogle) || "Google Translate" },
        { value: "ai", label: (labels && labels.engineAi) || "AI model (BYOK)" },
      ],
    },
    language: {
      control: "select",
      current: language && language.current,
      options: (language && language.options) || [],
    },
    provider: {
      control: "select",
      current: providerId,
      placeholder: {
        value: "",
        label: (labels && labels.providerPlaceholder) || "Select a provider",
        disabled: true,
        selected: providerId === "",
      },
      fallback: "",
      options: rows.map(({ value, label, detail, source }) => ({ value, label, detail, source })),
    },
    model: {
      control: "select",
      disabled: models.disabled,
      selectedProvider: providerId,
      selectedModel: models.selected,
      placeholder: models.placeholder || "",
      options: models.options,
      custom: models.custom,
    },
    endpoint: {
      control: "input",
      current: String(current.endpoint || ""),
      placeholder: "https://",
    },
    reasoning,
    // The panel renders these keys in this order; labels are localized chrome.
    rows: ["engine", "language", "provider", "model", "endpoint", "reasoning", "apiKey"],
    labels: {
      title: (labels && labels.title) || "DualTran Settings",
      engine: (labels && labels.engine) || "Translation engine",
      language: (labels && labels.language) || "Target language",
      provider: (labels && labels.provider) || "AI provider",
      model: (labels && labels.model) || "Model",
      endpoint: (labels && labels.endpoint) || "API endpoint",
      reasoning: (labels && labels.reasoningLabel) || "Reasoning effort",
      apiKey: (labels && labels.apiKey) || "API key",
      apiKeySet: (labels && labels.apiKeySet) || "Saved in the OS keychain",
      apiKeyMissing: (labels && labels.apiKeyMissing) || "Not set",
      setApiKey: (labels && labels.setApiKey) || "Set API key…",
      customModelId: (labels && labels.customModelId) || "Model id",
      modelPlaceholder: (labels && labels.modelPlaceholder) || "Choose a model",
      customModel: (labels && labels.customModel) || "Custom model…",
      loading: (labels && labels.loading) || "Loading provider catalogue…",
      catalogue: (labels && labels.catalogue) || "",
    },
  };
}

module.exports = {
  AI_DEFAULTS,
  CUSTOM_MODEL,
  REASONING_LEVELS,
  devIdFor,
  resolveProvider,
  providerApi,
  providerRows,
  modelRows,
  endpointAfterProviderChange,
  buildSettingsModel,
  resolveReasoning,
};
