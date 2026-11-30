"use strict";
/**
 * settings-model.test.js — the pure model behind the settings panel.
 *
 * The panel, the QuickPick and the conformance payload all render these rows,
 * so this file pins the product rules once: one alphabetical provider list,
 * a disabled empty placeholder, models that follow the provider, a stored value
 * that survives a catalogue change, and an endpoint that only follows an
 * autofill.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { projectCatalog, buildProviderList } = require("../src/catalog");
const {
  CUSTOM_MODEL,
  providerRows,
  modelRows,
  endpointAfterProviderChange,
  buildSettingsModel,
} = require("../src/settings-model");

const raw = {
  openai: { name: "OpenAI", models: { "gpt-6": {}, "gpt-4o": {} } },
  anthropic: { name: "Anthropic", models: { "claude-sonnet-4-5": {}, "claude-haiku-4-5": {} } },
  deepseek: { name: "DeepSeek", api: "https://api.deepseek.com", models: { "deepseek-chat": {} } },
  "moonshotai": { name: "Moonshot AI", api: "https://api.moonshot.ai/v1", models: { "kimi-k2": {} } },
  zebra: { name: "Zebra AI", api: "https://zebra.example/v1", models: { "z-1": {} } },
};
const catalogue = projectCatalog(raw);
const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

test("providerRows is one alphabetical list of built-ins and models.dev entries", () => {
  const rows = providerRows(catalogue);
  assert.ok(rows.length >= 6, `only ${rows.length} providers`);
  assert.equal(
    rows.filter((row) => row.value === "moonshot" || row.value === "moonshotai").length,
    1,
    "moonshot ↔ moonshotai must not repeat"
  );
  assert.ok(rows.some((row) => row.source === "built-in"), "no built-in provider left");
  assert.ok(rows.some((row) => row.source === "models.dev"), "models.dev providers were dropped");
  for (let i = 1; i < rows.length; i += 1) {
    assert.ok(collator.compare(rows[i - 1].label, rows[i].label) <= 0, `"${rows[i - 1].label}" before "${rows[i].label}"`);
  }
  assert.equal(new Set(rows.map((row) => row.value)).size, rows.length, "duplicate provider id");
  // A built-in keeps its curated id and still shows the catalogue's models.
  const openai = rows.find((row) => row.value === "openai");
  assert.ok(openai.models.some((model) => model.value === "gpt-6"), "openai lost its catalogue models");
});

test("modelRows is disabled without a provider and lists that provider's models", () => {
  const empty = modelRows(catalogue, "", "", { providerRequired: "Select a provider first", customModel: "Custom model…" });
  assert.equal(empty.disabled, true);
  assert.deepEqual(empty.options, []);
  assert.equal(empty.placeholder, "Select a provider first");

  const anthropic = modelRows(catalogue, "anthropic", "", { modelPlaceholder: "Choose a model", customModel: "Custom model…" });
  assert.equal(anthropic.disabled, false);
  assert.deepEqual(
    anthropic.options.map((model) => model.value),
    ["claude-haiku-4-5", "claude-sonnet-4-5"],
    "models must be alphabetical by label"
  );
  assert.equal(anthropic.placeholder, "Choose a model");
  assert.deepEqual(anthropic.custom, { value: CUSTOM_MODEL, label: "Custom model…" });
});

test("modelRows keeps a stored id the catalogue no longer lists, appended last", () => {
  const rows = modelRows(catalogue, "anthropic", "my-finetune-v1", { customModel: "Custom model…" });
  assert.equal(rows.selected, "my-finetune-v1");
  assert.equal(rows.options[rows.options.length - 1].value, "my-finetune-v1");
  assert.equal(new Set(rows.options.map((model) => model.value)).size, rows.options.length);
  // A listed id is not duplicated.
  const listed = modelRows(catalogue, "anthropic", "claude-haiku-4-5", {});
  assert.equal(listed.options.filter((model) => model.value === "claude-haiku-4-5").length, 1);
});

test("endpointAfterProviderChange follows an autofill and never a hand-edited value", () => {
  const openaiApi = "https://api.openai.com/v1";
  assert.equal(
    endpointAfterProviderChange({ previousProvider: "openai", endpoint: "", nextProvider: "deepseek", catalogue }),
    "https://api.deepseek.com"
  );
  assert.equal(
    endpointAfterProviderChange({ previousProvider: "openai", endpoint: openaiApi, nextProvider: "deepseek", catalogue }),
    "https://api.deepseek.com",
    "an endpoint that is still the previous autofill follows the new provider"
  );
  assert.equal(
    endpointAfterProviderChange({ previousProvider: "openai", endpoint: "https://proxy.example/v1", nextProvider: "deepseek", catalogue }),
    "https://proxy.example/v1",
    "a user-edited endpoint survives a provider switch"
  );
});

test("buildSettingsModel turns the rows into the payload the panel renders", () => {
  const language = { current: "zh-CN", options: [{ value: "zh-CN", label: "Chinese (Simplified) (zh-CN)" }] };
  const empty = buildSettingsModel({ catalogue, ai: {}, language, labels: {} });
  assert.equal(empty.provider.control, "select");
  assert.equal(empty.provider.current, "");
  assert.equal(empty.provider.placeholder.disabled, true);
  assert.equal(empty.provider.placeholder.selected, true);
  assert.equal(empty.provider.fallback, "");
  assert.ok(!empty.provider.options.some((option) => option.value === ""), "the placeholder must not be an option");
  assert.equal(empty.model.disabled, true);
  assert.equal(empty.reasoning.disabled, true);
  assert.equal(empty.reasoning.current, "lowest");
  assert.equal(empty.endpoint.current, "");
  assert.equal(empty.endpoint.placeholder, "https://");

  const configured = buildSettingsModel({
    catalogue,
    ai: { provider: "anthropic", model: "claude-sonnet-4-5", endpoint: "https://api.anthropic.com/v1", reasoning: "low", engine: "ai" },
    language,
    labels: { providerPlaceholder: "Select a provider" },
  });
  assert.equal(configured.provider.placeholder.selected, false);
  assert.equal(configured.provider.current, "anthropic");
  assert.equal(configured.model.selectedProvider, "anthropic");
  assert.equal(configured.model.selectedModel, "claude-sonnet-4-5");
  assert.equal(configured.model.disabled, false);
  assert.equal(configured.reasoning.disabled, false);
  assert.equal(configured.reasoning.current, "low");
  assert.equal(configured.engine.current, "ai");
});

test("providerRows and modelRows survive an empty catalogue", () => {
  const rows = providerRows(null);
  assert.ok(rows.length >= 12, "the built-ins must ship without a network");
  assert.ok(rows.every((row) => row.source === "built-in"));
  const models = modelRows(null, "openai", "", {});
  assert.ok(models.options.length > 0, "a built-in still offers its curated model offline");
  assert.equal(modelRows(null, "", "", {}).disabled, true);
});
