"use strict";
/**
 * capability.test.js — the provider list may only contain providers the host can call.
 *
 * This is the gate the 0.2.1 bug slipped through: the panel offered 200+ models.dev
 * entries while the transport spoke OpenAI-compatible HTTP only. It runs against the
 * catalogue that actually ships in the VSIX, not a five-provider fixture.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { snapshotCatalogue } = require("../src/catalog-data");
const { projectCatalog, buildProviderList } = require("../src/catalog");
const { dialectOf, isCallableProvider, SELF_CONTAINED_SDKS } = require("../src/capability");

const bundled = snapshotCatalogue();
const snapshot = bundled.data;

test("the bundled catalogue is the offline floor: complete and current enough", () => {
  assert.ok(snapshot.providers.length >= 150, `only ${snapshot.providers.length} providers in the snapshot`);
  for (const id of ["openai", "anthropic", "google", "deepseek", "moonshotai", "groq", "mistral", "xai"]) {
    assert.ok(snapshot.providers.some((provider) => provider.id === id), `the snapshot lost ${id}`);
  }
  for (const provider of snapshot.providers) {
    assert.ok(Array.isArray(provider.models) && provider.models.length > 0, `${provider.id} has no models`);
  }
  assert.match(bundled.fetchedAt, /^\d{4}-\d{2}-\d{2}$/, "fetchedAt must be a date");
  assert.equal(bundled.source, "bundled");
});

test("every offered provider resolves to a transport that can actually call it", () => {
  for (const provider of snapshot.providers) {
    assert.ok(isCallableProvider(provider), `${provider.id} is offered but has neither an api base nor a bundled SDK`);
    assert.ok(dialectOf(provider), `${provider.id} has no dialect`);
  }
});

test("the dialects cover what the catalogue actually carries", () => {
  const byId = Object.fromEntries(snapshot.providers.map((provider) => [provider.id, provider]));
  assert.equal(dialectOf(byId.anthropic), "anthropic", "Anthropic speaks the messages API, not chat/completions");
  assert.equal(dialectOf(byId.google), "google", "Gemini speaks generateContent");
  assert.equal(dialectOf(byId.openai), "openai");
  assert.equal(dialectOf(byId.deepseek), "openai-compatible");
  assert.equal(byId.azure, undefined, "azure needs a resource name the panel cannot provide yet");
  assert.equal(byId["google-vertex"], undefined, "vertex needs a project/region the panel cannot provide yet");
});

test("a provider with no api and no bundled SDK is never offered", () => {
  const ghost = projectCatalog({ ghost: { name: "Ghost", models: { m: { name: "M" } } } });
  assert.equal(ghost.providers.length, 0, "a provider the host cannot call must not be listed");
  const native = projectCatalog({
    anthropic: { name: "Anthropic", npm: "@ai-sdk/anthropic", models: { "claude-sonnet-4-5": { name: "Claude Sonnet 4.5" } } },
  });
  assert.equal(native.providers[0].id, "anthropic", "a native-dialect provider without an api base is still callable");
  assert.equal(native.providers[0].npm, "@ai-sdk/anthropic");
});

test("the panel's provider list is the capability-filtered snapshot", () => {
  const list = buildProviderList(snapshot.providers, snapshot.modelsById);
  assert.ok(list.length >= 150, `the panel would render only ${list.length} providers`);
  const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
  for (let i = 1; i < list.length; i += 1) {
    assert.ok(collator.compare(list[i - 1].name, list[i].name) <= 0, `"${list[i - 1].name}" before "${list[i].name}"`);
  }
  assert.ok(SELF_CONTAINED_SDKS.includes("@ai-sdk/anthropic"));
});
