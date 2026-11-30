"use strict";
/**
 * panel-dom.test.js — the real panel HTML, rendered from the catalogue that
 * ships in the VSIX.
 *
 * 0.2.1 shipped a panel whose test fixture had five providers and whose e2e only
 * checked that a tab opened. This test parses the model embedded in the generated
 * HTML, so "the dropdown exists" and "the dropdown is populated" are two different
 * assertions — and the populated one runs against the bundled snapshot.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const { snapshotCatalogue } = require("../src/catalog-data");
const { buildSettingsModel } = require("../src/settings-model");

function loadExtension() {
  const Module_ = Module;
  const stub = {
    l10n: { t: (message) => message },
    window: {
      createTextEditorDecorationType: () => ({ dispose() {} }),
      createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
      showWarningMessage() {},
      showErrorMessage() {},
      showInformationMessage() {},
      showQuickPick: async () => undefined,
      showInputBox: async () => undefined,
      createWebviewPanel: () => ({ webview: {}, reveal() {}, onDidDispose() {} }),
    },
    workspace: {
      getConfiguration: () => ({ get: (_key, fallback) => fallback, update: async () => {} }),
      onDidChangeConfiguration: () => ({ dispose() {} }),
    },
    commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => {} },
    StatusBarAlignment: { Right: 2 },
    ThemeColor: class {},
    DecorationRangeBehavior: { ClosedClosed: 1 },
    Range: class {},
    ViewColumn: { Beside: -2, Active: 1 },
    ConfigurationTarget: { Global: 1 },
  };
  const original = Module_._load;
  Module_._load = function (request, parent, isMain) {
    if (request === "vscode") return stub;
    return original.apply(this, arguments);
  };
  try {
    const resolved = require.resolve("../extension.js");
    delete require.cache[resolved];
    return require(resolved);
  } finally {
    Module_._load = original;
  }
}

/** The model the webview is bootstrapped with, read back out of the HTML. */
function embeddedModel(html) {
  const match = /const vscode = acquireVsCodeApi\(\);\s*let model = ([\s\S]*?);\n\n/.exec(html);
  assert.ok(match, "the panel HTML no longer embeds a model");
  return JSON.parse(match[1]);
}

const catalogue = snapshotCatalogue().data;

test("the panel renders the whole bundled catalogue into the provider select", () => {
  const ext = loadExtension();
  const html = ext.renderSettingsHtml(
    buildSettingsModel({
      catalogue,
      ai: { provider: "", endpoint: "", model: "", reasoning: "lowest" },
      language: { current: "zh-CN", options: [{ value: "zh-CN", label: "Chinese (Simplified) (zh-CN)" }] },
      labels: {},
    })
  );
  const model = embeddedModel(html);
  assert.ok(model.provider.options.length >= 150, `only ${model.provider.options.length} providers reach the select`);
  const ids = model.provider.options.map((option) => option.value);
  for (const id of ["anthropic", "google-gemini", "openai", "deepseek", "moonshot", "siliconflow"]) {
    assert.ok(ids.includes(id), `the provider select lost ${id}`);
  }
  // The empty state is a disabled placeholder that is not itself an option.
  assert.equal(model.provider.placeholder.value, "");
  assert.equal(model.provider.placeholder.disabled, true);
  assert.equal(model.provider.placeholder.selected, true);
  assert.ok(!ids.includes(""), "the placeholder must not be part of the options");
  // Unconfigured: the model and reasoning selects are disabled placeholders.
  assert.equal(model.model.disabled, true);
  assert.deepEqual(model.model.options, []);
  assert.equal(model.reasoning.disabled, true);
  // The engine list no longer claims to be OpenAI-only.
  const engineLabels = model.engine.options.map((option) => option.label).join(" | ");
  assert.match(engineLabels, /AI/);
  assert.ok(!/OpenAI-compatible/i.test(engineLabels), "the engine label still says OpenAI-compatible");
});

test("a configured provider fills the model select from the same catalogue", () => {
  const ext = loadExtension();
  const html = ext.renderSettingsHtml(
    buildSettingsModel({
      catalogue,
      ai: { provider: "anthropic", endpoint: "https://api.anthropic.com/v1", model: "claude-sonnet-4-5", reasoning: "lowest" },
      language: { current: "en", options: [{ value: "en", label: "English (en)" }] },
      labels: {},
    })
  );
  const model = embeddedModel(html);
  assert.equal(model.model.disabled, false);
  assert.ok(model.model.options.length > 0, "Anthropic must offer its models");
  assert.ok(model.model.options.some((option) => option.value === "claude-sonnet-4-5"));
  assert.equal(model.model.custom.value, "__custom_model__");
  assert.equal(model.provider.placeholder.selected, false);
  assert.equal(model.endpoint.current, "https://api.anthropic.com/v1");
});
