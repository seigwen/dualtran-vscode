/**
 * DualTran for VS Code — translate the selection and keep it visible next to the code.
 *
 * Two surfaces, the same engine as the browser extension:
 *   • inline  — the translation is rendered as a ghost line under the selection (toggle off with Esc)
 *   • panel   — source and translation side by side in a webview
 */
"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");

/**
 * Runtime strings go through VS Code's own l10n (l10n/bundle.l10n.<locale>.json),
 * which is keyed by the *English text*. Callers name a catalogue key, so the key
 * is resolved through package.nls.json first — passing the bare key to l10n.t
 * would render the key name (l10n only falls back to its argument).
 */
const NLS = require("./package.nls.json");
const t = (key, ...args) => {
  const message = typeof NLS[key] === "string" ? NLS[key] : key;
  return args.length ? vscode.l10n.t(message, ...args.map(String)) : vscode.l10n.t(message);
};
const { translate, providerRequiredError } = require("./src/translate");
const { buildProviderList, resolveReasoning } = require("./src/catalog");
const { loadCatalogue, snapshotCatalogue, catalogPath } = require("./src/catalog-data");
const {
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
} = require("./src/settings-model");

const pkg = require("./package.json");
const {
  detectPlatform,
  feedbackChoices,
} = require("./src/feedback");

/** @type {vscode.TextEditorDecorationType | undefined} */
let ghost;
/**
 * The Escape binding is scoped to this context key (package.json): Escape is
 * shared with the editor (suggestion widget, find, parameter hints), so it may
 * only reach DualTran while a ghost line is actually on screen.
 */
const GHOST_CONTEXT_KEY = "dualtran.ghostVisible";
/** Documents that currently carry a ghost line. */
const ghostDocuments = new Set();
/** @type {vscode.StatusBarItem | undefined} */
let status;
/** @type {vscode.WebviewPanel | undefined} */
let panel;
/** @type {vscode.WebviewPanel | undefined} */
let settingsPanel;

/** AI settings live in the extension's global state; settings.json keeps the non-AI ones. */
const AI_STATE_KEY = "ai";

/** Last catalogue the extension resolved; the panel and the request path share it. */
let catalogueState = null;

/** Resolve the catalogue once per session (cache → network → bundled snapshot). */
async function ensureCatalogue(context) {
  if (!catalogueState) catalogueState = await loadCatalogue(context);
  return catalogueState;
}

/**
 * The target languages, read from the manifest's enum so the Settings dropdown
 * and the QuickPick can never drift apart. One entry per enum slot.
 */
const TARGET = pkg.contributes.configuration.properties["dualtran.targetLanguage"];
const LANGUAGES = (TARGET.enum || []).map((code, index) => [
  code,
  (TARGET.enumDescriptions && TARGET.enumDescriptions[index]) || code,
]);
const TARGET_CODES = new Set(LANGUAGES.map(([code]) => code));

/**
 * A target language only ever comes from the enum: a hand-edited setting with an
 * unknown code falls back to the current/default value instead of being sent to
 * the engine. Known codes pass through untouched (case is the caller's business).
 */
function normalizeTargetLanguage(code, fallback = TARGET.default) {
  const value = typeof code === "string" ? code.trim() : "";
  if (TARGET_CODES.has(value)) return value;
  return TARGET_CODES.has(fallback) ? fallback : TARGET.default;
}

/**
 * The AI settings live in the extension's global state (the settings schema
 * cannot carry a live catalogue). Nothing here falls back to a provider: a
 * fresh install is unconfigured (`""`) and `runTranslate` refuses to call out
 * until the user picks one.
 */
function aiSettings(context) {
  const stored = (context && context.globalState && context.globalState.get(AI_STATE_KEY)) || {};
  const pick = (key) => (typeof stored[key] === "string" ? stored[key] : AI_DEFAULTS[key]);
  return {
    provider: pick("provider").trim(),
    endpoint: pick("endpoint"),
    model: pick("model"),
    reasoning: pick("reasoning") || AI_DEFAULTS.reasoning,
  };
}

/** Merge a patch into the AI settings; returns the stored shape. */
async function updateAi(context, patch) {
  const next = { ...aiSettings(context), ...patch };
  if (context && context.globalState) await context.globalState.update(AI_STATE_KEY, next);
  return next;
}

/**
 * 0.2.x kept the AI settings in settings.json. Import them once when global
 * state has nothing yet, so an upgrade never loses a configured provider.
 * (`getConfiguration().get` still answers for keys the manifest no longer
 * declares — writing them back is what VS Code refuses.)
 */
async function migrateAiSettings(context) {
  if (!context || !context.globalState) return;
  if (context.globalState.get(AI_STATE_KEY)) return;
  const c = vscode.workspace.getConfiguration("dualtran");
  const legacy = {
    provider: String(c.get("ai.provider", "") || ""),
    endpoint: String(c.get("ai.endpoint", "") || ""),
    model: String(c.get("ai.model", "") || ""),
    reasoning: String(c.get("ai.reasoning", AI_DEFAULTS.reasoning) || AI_DEFAULTS.reasoning),
  };
  const touched =
    legacy.provider !== "" || legacy.endpoint !== "" || legacy.model !== "" || legacy.reasoning !== AI_DEFAULTS.reasoning;
  if (touched) await context.globalState.update(AI_STATE_KEY, legacy);
}

function config(context) {
  const c = vscode.workspace.getConfiguration("dualtran");
  return {
    engine: c.get("engine", "google"),
    sourceLanguage: c.get("sourceLanguage", "auto"),
    targetLanguage: normalizeTargetLanguage(c.get("targetLanguage", TARGET.default)),
    ...aiSettings(context),
  };
}

/** The unconfigured-state defaults, exported so tests can pin them. */
function configDefaults() {
  return { ...AI_DEFAULTS };
}

/**
 * The model picker of the provider step, computed once so the QuickPick and the
 * conformance payload describe the same rows. With no provider it is disabled
 * and says so; the reasoning sentinel is a separate setting and stays `lowest`.
 */
function pickModelStep({ provider: providerId, catalog }) {
  const empty = !providerId || !String(providerId).trim();
  if (empty) {
    return { disabled: true, placeholder: t("providerRequiredForModel"), options: [] };
  }
  const resolved = resolveProvider(providerId, catalog);
  return {
    disabled: false,
    placeholder: t("pickModelPlaceholder", resolved.name),
    options: resolved.models.map((model) => ({ value: model.id, label: model.label })),
  };
}

/**
 * The key lives in SecretStorage and is configured in the settings panel.
 * A translation never opens an input box for it: the command path routes an
 * incomplete AI setup to the panel instead (see ensureAiReady).
 */
async function apiKey(context) {
  const key = await context.secrets.get("dualtran.aiKey");
  if (!key) throw new Error("AI mode needs an API key.");
  return key;
}

/** True when the AI engine has everything a request needs; otherwise open the panel. */
async function ensureAiReady(context) {
  const cfg = config(context);
  if (cfg.engine !== "ai") return true;
  const key = context.secrets ? await context.secrets.get("dualtran.aiKey") : "";
  if (cfg.provider && cfg.model && key) return true;
  // Never a half-configured request: show the place where provider, model,
  // endpoint, reasoning and the key all live.
  await openSettings(context);
  vscode.window.showWarningMessage(t("aiNeedsSetup"));
  return false;
}

/** Turn a transport failure into a message that says what to do about it. */
async function reportTranslateError(context, error) {
  const code = error && error.code;
  if (code === "NETWORK") {
    const choice = await vscode.window.showErrorMessage(t("errorGoogleNetwork"), t("actionOpenSettings"));
    if (choice) await openSettings(context);
    return;
  }
  if (code === "RATE_LIMITED") {
    vscode.window.showWarningMessage(t("errorGoogleRateLimited"));
    return;
  }
  vscode.window.showErrorMessage(t("DualTran: {0}", error && error.message ? error.message : error));
}

function selectionOrLine(editor) {
  const sel = editor.selection;
  if (!sel.isEmpty) return editor.document.getText(sel);
  return editor.document.lineAt(sel.active.line).text;
}

async function runTranslate(context, text) {
  const cfg = config(context);
  // Unconfigured AI: report the localized requirement and send nothing — no
  // catalogue fetch, no key prompt, no request.
  if (cfg.engine === "ai" && !cfg.provider) {
    const error = providerRequiredError();
    error.message = t("Choose an AI provider in settings before translating.");
    throw error;
  }
  let reasoning = "";
  let catalogue = null;
  if (cfg.engine === "ai") {
    // The snapshot is the floor, so this never leaves the request without a list.
    catalogue = await ensureCatalogue(context);
    if (cfg.reasoning !== "default") {
      // Unknown models resolve to "" — a parameter the endpoint invents would only cause a 400.
      const levels =
        catalogue.data.reasoning[devIdFor(cfg.provider)] && catalogue.data.reasoning[devIdFor(cfg.provider)][cfg.model];
      reasoning = resolveReasoning(cfg.reasoning, levels);
    }
  }
  const opts = {
    engine: cfg.engine,
    sourceLanguage: cfg.sourceLanguage,
    targetLanguage: cfg.targetLanguage,
    ai: {
      provider: cfg.provider,
      endpoint: cfg.endpoint,
      model: cfg.model,
      reasoning,
      key: cfg.engine === "ai" ? await apiKey(context) : "",
      catalogue: catalogue && catalogue.data,
    },
  };
  return translate(text, opts);
}

/**
 * Publish whether a ghost line is on screen. Until this flips to true the
 * Escape keybinding does not match, so Escape keeps doing the editor's own
 * work (dismissing the suggestion widget, closing find, …) and can never fire
 * `dualtran.clearInline` before the extension has activated — the cause of the
 * old "command 'dualtran.escape' not found" toast.
 */
function publishGhostContext() {
  // The unit stubs do not always provide commands.executeCommand; production does.
  if (typeof vscode.commands.executeCommand !== "function") return Promise.resolve();
  return vscode.commands.executeCommand("setContext", GHOST_CONTEXT_KEY, ghostDocuments.size > 0);
}

/** Paint a ghost translation after `range` and mark the document as showing one. */
function showGhost(editor, range, result) {
  editor.setDecorations(ghost, [
    { range, renderOptions: { after: { contentText: "  " + result.replace(/\s*\n\s*/g, " ") } } },
  ]);
  ghostDocuments.add(editor.document.uri.toString());
  void publishGhostContext();
}

/** Remove every ghost line, drop the Escape binding's precondition, clear status. */
async function clearGhost() {
  vscode.window.visibleTextEditors.forEach((ed) => ed.setDecorations(ghost, []));
  ghostDocuments.clear();
  paintStatus("");
  await publishGhostContext();
}

function paintStatus(text, busy) {
  if (!status) return;
  if (text) {
    status.text = (busy ? "$(sync~spin) " : "$(globe) ") + text;
    status.tooltip = text;
    status.show();
    clearTimeout(paintStatus._t);
    paintStatus._t = setTimeout(() => status.hide(), 6000);
  } else {
    status.tooltip = undefined;
    status.hide();
  }
}

/**
 * The translate entry points render this as the primary action (status bar for
 * inline / panel, command palette for replace), so an unconfigured AI setting
 * disables it and shows the requirement in its tooltip instead of letting the
 * click fail.
 */
function paintTranslateAction(actionText, ready) {
  if (!status) return;
  status.text = `${ready ? "$(globe)" : "$(lock)"} ${actionText}`;
  status.tooltip = ready ? actionText : t("Choose an AI provider in settings before translating.");
  // An unconfigured AI engine makes the click open the settings panel instead
  // of failing on a request with no provider.
  status.command = ready ? "dualtran.translateInline" : "dualtran.openSettings";
  status.show();
}

/** Repaint the status bar's primary action for the current configuration. */
function paintPrimary(context) {
  paintTranslateAction(t("statusTranslateAction"), !aiUnconfigured(context));
}

/** True when the AI engine is selected but no provider has been chosen yet. */
function aiUnconfigured(context) {
  const cfg = config(context);
  return cfg.engine === "ai" && !cfg.provider;
}

/**
 * Write the picked provider. The endpoint value follows the provider when the
 * stored endpoint is empty or is exactly what a previous provider autofilled;
 * a user-edited endpoint is never overwritten. Nothing is written for no id.
 */
async function applyProviderPick(context, provider, catalog) {
  if (!provider || !provider.id) return false;
  const ai = aiSettings(context);
  const endpoint = endpointAfterProviderChange({
    previousProvider: ai.provider,
    endpoint: ai.endpoint,
    nextProvider: provider.id,
    catalogue: catalog,
  });
  await updateAi(context, { provider: provider.id, endpoint });
  await vscode.workspace.getConfiguration("dualtran").update("engine", "ai", vscode.ConfigurationTarget.Global);
  if (settingsPanel) await refreshSettingsPanel(context);
  paintPrimary(context);
  return true;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function showPanel(context, source, result, targetLang) {
  const nonce = String(Math.random()).slice(2);
  const csp = `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';`;
  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>
  body { font: 13px/1.6 var(--vscode-font-family); color: var(--vscode-foreground); margin: 0; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 1px; background: var(--vscode-panel-border); height: 100vh; }
  section { background: var(--vscode-editor-background); padding: 14px 16px; overflow: auto; }
  h2 { font-size: 11px; letter-spacing: .08em; text-transform: uppercase; color: var(--vscode-descriptionForeground); margin: 0 0 10px; }
  pre { white-space: pre-wrap; word-break: break-word; margin: 0; font: inherit; }
</style></head>
<body><div class="grid">
  <section><h2>Source</h2><pre>${escapeHtml(source)}</pre></section>
  <section><h2>${escapeHtml(targetLang)}</h2><pre>${escapeHtml(result)}</pre></section>
</div>
<script nonce="${nonce}">const vscode = acquireVsCodeApi();</script>
</body></html>`;

  if (panel) {
    panel.webview.html = html;
    panel.reveal(vscode.ViewColumn.Beside, true);
    return;
  }
  panel = vscode.window.createWebviewPanel("dualtran.panel", "DualTran", vscode.ViewColumn.Beside, {
    enableScripts: true,
    retainContextWhenHidden: true,
  });
  panel.webview.html = html;
  panel.onDidDispose(() => (panel = undefined), null, context.subscriptions);
}

/** Localized chrome for the settings panel; provider/model names are data. */
const REASONING_KEYS = {
  lowest: "settingsReasoningLowest",
  default: "settingsReasoningDefault",
  none: "cfgReasoningNone",
  minimal: "cfgReasoningMinimal",
  low: "cfgReasoningLow",
  medium: "cfgReasoningMedium",
  high: "cfgReasoningHigh",
  xhigh: "cfgReasoningXhigh",
  max: "cfgReasoningMax",
};

function settingsLabels() {
  return {
    title: t("settingsTitle"),
    engine: t("settingsEngine"),
    language: t("settingsLanguage"),
    provider: t("settingsProvider"),
    model: t("settingsModel"),
    endpoint: t("settingsEndpoint"),
    reasoningLabel: t("settingsReasoning"),
    apiKey: t("settingsApiKey"),
    apiKeySet: t("settingsApiKeySet"),
    apiKeyMissing: t("settingsApiKeyMissing"),
    setApiKey: t("settingsSetApiKey"),
    customModelId: t("settingsCustomModelId"),
    customModel: t("settingsCustomModel"),
    modelPlaceholder: t("pickModelPlaceholder"),
    providerRequired: t("providerRequiredForModel"),
    providerPlaceholder: t("providerPlaceholder"),
    engineGoogle: t("cfgEngineGoogle"),
    engineAi: t("cfgEngineAi"),
    loading: t("settingsLoading"),
    reasoning: Object.fromEntries(REASONING_LEVELS.map((level) => [level, t(REASONING_KEYS[level])])),
  };
}

/**
 * The settings surface, built from the shared model so the panel, the tests and
 * the conformance payload render the same rows. `extra` carries the catalogue
 * status line the panel shows under the title.
 */
function catalogueNote(state) {
  if (!state) return t("settingsLoading");
  const count = state.data && state.data.providers ? state.data.providers.length : 0;
  if (state.source === "bundled") {
    const bundled = t("settingsCatalogueBundled", String(count), state.fetchedAt || "");
    return state.error ? `${t("settingsCatalogueFailed")} · ${bundled}` : bundled;
  }
  return t("settingsCatalogueReady", String(count));
}

async function settingsModel(context, state) {
  const cfg = vscode.workspace.getConfiguration("dualtran");
  const key = context && context.secrets ? await context.secrets.get("dualtran.aiKey") : "";
  const model = buildSettingsModel({
    catalogue: state && state.data,
    ai: { ...aiSettings(context), engine: cfg.get("engine", "google") },
    language: {
      current: normalizeTargetLanguage(cfg.get("targetLanguage", TARGET.default)),
      options: LANGUAGES.map(([code, label]) => ({ value: code, label: `${label} (${code})` })),
    },
    labels: settingsLabels(),
  });
  model.apiKey = {
    current: key ? t("settingsApiKeySet") : t("settingsApiKeyMissing"),
    action: t("settingsSetApiKey"),
    saved: Boolean(key),
  };
  model.catalogue = {
    providers: state && state.data && state.data.providers ? state.data.providers.length : 0,
    source: (state && state.source) || "",
    note: catalogueNote(state),
  };
  return model;
}

/** The webview: a dumb renderer of the model above, one row per setting. */
function renderSettingsHtml(model) {
  const nonce = String(Math.random()).slice(2);
  const csp = `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';`;
  const data = JSON.stringify(model).replace(/</g, "\\u003c");
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>
  body { font: 13px/1.5 var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); margin: 0; }
  main { max-width: 720px; padding: 20px 22px 30px; }
  h1 { font-size: 12px; letter-spacing: .08em; text-transform: uppercase; color: var(--vscode-descriptionForeground); margin: 0 0 4px; }
  .sub { color: var(--vscode-descriptionForeground); font-size: 12px; margin: 0 0 18px; }
  .row { display: grid; grid-template-columns: 170px minmax(0, 1fr); gap: 4px 16px; align-items: center; padding: 9px 0; border-top: 1px solid var(--vscode-panel-border); }
  .cell { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
  select, input { width: 100%; box-sizing: border-box; font: inherit; padding: 4px 6px; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); border-radius: 2px; }
  select:disabled, input:disabled { opacity: .55; }
  .hint { color: var(--vscode-descriptionForeground); font-size: 12px; }
  .inline { display: flex; gap: 10px; align-items: center; }
  button { font: inherit; color: var(--vscode-button-foreground); background: var(--vscode-button-background); border: 0; padding: 4px 10px; border-radius: 2px; cursor: pointer; white-space: nowrap; }
  button:hover { background: var(--vscode-button-hoverBackground); }
  #customWrap { display: none; }
</style></head>
<body><main>
<h1 id="title"></h1>
<p class="sub" id="catalogue"></p>
<div id="rows"></div>
</main>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
let model = ${data};

const el = (tag, props, kids) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (key === "text") node.textContent = value;
    else if (key === "class" || key === "className") node.className = value;
    else if (value !== undefined && value !== null) node.setAttribute(key, value);
  }
  for (const kid of kids || []) node.appendChild(kid);
  return node;
};

function options(list, current) {
  return list.map((item) => {
    const option = el("option", { value: item.value, text: item.label });
    if (item.disabled) option.disabled = true;
    if (item.value === current) option.selected = true;
    return option;
  });
}

let customInput;

function selectRow(key, spec, current, disabled) {
  const select = el("select", { "data-key": key });
  if (disabled) select.disabled = true;
  for (const option of options(spec, current)) select.appendChild(option);
  return select;
}

function render() {
  const focused = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.key : "";
  document.getElementById("title").textContent = model.labels.title;
  document.getElementById("catalogue").textContent = model.catalogue.note || "";
  const rows = document.getElementById("rows");
  rows.textContent = "";

  const labels = model.labels;
  const addRow = (key, label, cell, hint) => {
    const wrap = el("div", { className: "cell" }, hint ? [hint] : []);
    cell.forEach((node) => wrap.appendChild(node));
    rows.appendChild(el("div", { className: "row" }, [el("label", { text: label }), wrap]));
  };

  addRow("engine", labels.engine, [selectRow("engine", model.engine.options, model.engine.current, false)]);
  addRow("language", labels.language, [selectRow("language", model.language.options, model.language.current, false)]);

  const providerSpec = [model.provider.placeholder].concat(model.provider.options);
  addRow("provider", labels.provider, [selectRow("provider", providerSpec, model.provider.current, false)]);

  const modelSpec = model.model.options.slice();
  let modelCurrent = model.model.selectedModel;
  const known = modelSpec.some((item) => item.value === modelCurrent);
  if (!model.model.disabled) modelSpec.push({ value: model.model.custom.value, label: model.model.custom.label });
  if (model.model.selectedModel && !known) modelCurrent = model.model.custom.value;
  const modelSelect = el("select", { "data-key": "model" });
  if (model.model.disabled) {
    modelSelect.disabled = true;
    modelSelect.appendChild(el("option", { value: "", text: model.model.placeholder || "" }));
  } else {
    if (!model.model.selectedModel) modelSelect.appendChild(el("option", { value: "", text: model.model.placeholder || "", disabled: "disabled", selected: "selected" }));
    for (const option of options(modelSpec, modelCurrent)) modelSelect.appendChild(option);
  }
  customInput = el("input", { "data-key": "model", type: "text", placeholder: labels.customModelId });
  customInput.value = model.model.selectedModel && !known ? model.model.selectedModel : "";
  const customWrap = el("div", { id: "customWrap", className: "inline" }, [customInput]);
  addRow("model", labels.model, [modelSelect, customWrap]);

  const endpoint = el("input", { "data-key": "endpoint", type: "text", placeholder: model.endpoint.placeholder });
  endpoint.value = model.endpoint.current || "";
  addRow("endpoint", labels.endpoint, [endpoint]);

  addRow("reasoning", labels.reasoning, [selectRow("reasoning", model.reasoning.options, model.reasoning.current, model.reasoning.disabled)]);

  const keyButton = el("button", { type: "button", id: "apiKeyButton", text: labels.setApiKey });
  addRow("apiKey", labels.apiKey, [el("div", { className: "inline" }, [el("span", { className: "hint", text: model.apiKey.current }), keyButton])]);

  const custom = document.getElementById("customWrap");
  custom.style.display = modelSelect.value === model.model.custom.value ? "flex" : "none";
  if (focused) {
    const again = rows.querySelector('[data-key="' + focused + '"]');
    if (again && again.focus) again.focus();
  }
}

document.getElementById("rows").addEventListener("change", (event) => {
  const key = event.target.dataset.key;
  if (!key) return;
  if (key === "model" && event.target.value === model.model.custom.value) {
    const wrap = document.getElementById("customWrap");
    wrap.style.display = "flex";
    wrap.querySelector("input").focus();
    return;
  }
  vscode.postMessage({ key, value: event.target.value });
});

document.getElementById("rows").addEventListener("click", (event) => {
  if (event.target && event.target.id === "apiKeyButton") vscode.postMessage({ key: "apiKey" });
});

window.addEventListener("message", (event) => {
  if (event.data && event.data.type === "model") {
    model = event.data.model;
    render();
  }
});

render();
</script>
</body></html>`;
}

async function refreshSettingsPanel(context) {
  if (!settingsPanel) return;
  const state = catalogueState || snapshotCatalogue();
  const model = await settingsModel(context, state);
  settingsPanel.webview.postMessage({ type: "model", model });
}

async function handleSettingsMessage(context, message) {
  if (!message || typeof message.key !== "string") return;
  const cfg = vscode.workspace.getConfiguration("dualtran");
  try {
    if (message.key === "engine") {
      await cfg.update("engine", message.value === "ai" ? "ai" : "google", vscode.ConfigurationTarget.Global);
    } else if (message.key === "language") {
      await cfg.update("targetLanguage", normalizeTargetLanguage(message.value), vscode.ConfigurationTarget.Global);
    } else if (message.key === "provider") {
      // The panel already rendered a catalogue; never block an edit on the network.
      const state = catalogueState || snapshotCatalogue();
      await applyProviderPick(context, { id: String(message.value || "") }, state.data);
    } else if (message.key === "model") {
      await updateAi(context, { model: String(message.value || "").trim() });
    } else if (message.key === "endpoint") {
      await updateAi(context, { endpoint: String(message.value || "") });
    } else if (message.key === "reasoning") {
      await updateAi(context, { reasoning: REASONING_LEVELS.includes(message.value) ? message.value : "lowest" });
    } else if (message.key === "apiKey") {
      await vscode.commands.executeCommand("dualtran.setApiKey");
    } else {
      return;
    }
  } catch (error) {
    vscode.window.showErrorMessage(t("settingsSaveFailed", error && error.message ? error.message : error));
  }
  await refreshSettingsPanel(context);
  paintPrimary(context);
}

/**
 * The settings panel: the only place a provider and its models can be offered
 * as real dropdowns (the manifest schema is static JSON). Opened from the
 * command palette, the status bar while unconfigured, and after a QuickPick.
 */
async function openSettings(context) {
  if (settingsPanel) {
    settingsPanel.reveal(vscode.ViewColumn.Active, false);
    await refreshSettingsPanel(context);
    return settingsPanel;
  }
  // Render immediately from the bundled snapshot (always complete), then let the
  // network refresh replace it in place.
  const model = await settingsModel(context, snapshotCatalogue());
  settingsPanel = vscode.window.createWebviewPanel("dualtran.settings", t("settingsTitle"), vscode.ViewColumn.Active, {
    enableScripts: true,
    retainContextWhenHidden: true,
  });
  settingsPanel.webview.html = renderSettingsHtml(model);
  settingsPanel.webview.onDidReceiveMessage((message) => handleSettingsMessage(context, message), null, context.subscriptions);
  settingsPanel.onDidDispose(() => (settingsPanel = undefined), null, context.subscriptions);

  ensureCatalogue(context, { refresh: true })
    .then(() => refreshSettingsPanel(context))
    .catch(() => {});
  return settingsPanel;
}

function activate(context) {
  ghost = vscode.window.createTextEditorDecorationType({
    after: {
      margin: "0 0 0 2em",
      color: new vscode.ThemeColor("editorCodeLens.foreground"),
      fontStyle: "italic",
    },
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
  });

  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  status.command = "dualtran.translateInline";
  context.subscriptions.push(status);

  const cmd = (id, fn) => context.subscriptions.push(vscode.commands.registerCommand(id, fn));

  // The status-bar item IS the primary translate button; show it as disabled
  // (lock + tooltip) while the AI engine has no provider, and re-paint it
  // whenever the provider setting changes.
  void migrateAiSettings(context);
  paintPrimary(context);
  // Re-evaluate on any settings change; a host without the event (unit stub) still works.
  if (typeof vscode.workspace.onDidChangeConfiguration === "function") {
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(() => paintPrimary(context)));
  }

  cmd("dualtran.translateInline", async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return void vscode.window.showWarningMessage(t("warnOpenFile"));
    const text = selectionOrLine(editor).trim();
    if (!text) return;
    if (!(await ensureAiReady(context))) return;
    try {
      paintStatus(t("translating…"), true);
      const result = await runTranslate(context, text);
      const line = editor.selection.end.line;
      const endChar = editor.document.lineAt(line).range.end.character;
      const range = new vscode.Range(line, 0, line, endChar);
      showGhost(editor, range, result);
      paintStatus(result.slice(0, 60) + (result.length > 60 ? "…" : ""));
    } catch (e) {
      await reportTranslateError(context, e);
      paintStatus("");
    }
  });

  cmd("dualtran.clearInline", clearGhost);

  cmd("dualtran.translatePanel", async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return void vscode.window.showWarningMessage(t("warnOpenFile"));
    const text = selectionOrLine(editor).trim();
    if (!text) return;
    if (!(await ensureAiReady(context))) return;
    try {
      paintStatus(t("translating…"), true);
      const result = await runTranslate(context, text);
      showPanel(context, text, result, config(context).targetLanguage);
      paintStatus("");
    } catch (e) {
      await reportTranslateError(context, e);
      paintStatus("");
    }
  });

  cmd("dualtran.replaceSelection", async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return;
    if (editor.selection.isEmpty) return void vscode.window.showWarningMessage(t("warnSelectText"));
    if (!(await ensureAiReady(context))) return;
    const text = editor.document.getText(editor.selection);
    try {
      const result = await runTranslate(context, text);
      await editor.edit((b) => b.replace(editor.selection, result));
    } catch (e) {
      await reportTranslateError(context, e);
    }
  });

  cmd("dualtran.pickTarget", async () => {
    const current = config(context).targetLanguage;
    const pick = await vscode.window.showQuickPick(
      LANGUAGES.map(([code, label]) => ({ label: label, description: code, code })),
      { title: t("DualTran — target language") }
    );
    if (!pick) return;
    // Only a code the enum knows is ever written (or sent): anything else keeps the current one.
    const code = normalizeTargetLanguage(pick.code, current);
    if (code === pick.code) {
      await vscode.workspace.getConfiguration("dualtran").update("targetLanguage", code, vscode.ConfigurationTarget.Global);
    }
  });

  cmd("dualtran.openSettings", () => openSettings(context));

  // Feedback channel (FEEDBACK SPEC 1.0.0): one palette command, two channels.
  // The QuickPick is the entry (2 actions from the palette); nothing is sent
  // until the user picks a destination (F4).
  cmd("dualtran.reportProblem", async () => {
    const choices = feedbackChoices(t, {
      version: pkg.version,
      hostVersion: vscode.version,
      platform: detectPlatform(),
    });
    const picked = await vscode.window.showQuickPick(choices, {
      title: t("btnFeedback"),
      placeHolder: t("feedbackIntro"),
      ignoreFocusOut: true,
    });
    if (picked && picked.target && typeof vscode.env.openExternal === "function") {
      await vscode.env.openExternal(vscode.Uri.parse(picked.target));
    }
  });

  cmd("dualtran.pickProvider", async () => {
    const state = await ensureCatalogue(context);
    const catalog = state.data;
    if (state.error) vscode.window.showWarningMessage(t("settingsCatalogueFailed") + " · " + state.error);
    // One list: buildProviderList already merged the built-ins into the
    // catalogue and sorted the result — render it as given, no divider. The
    // empty placeholder is a single disabled row that only shows the current
    // unconfigured state; it is not a pickable entry and there is no "None".
    const list = buildProviderList(catalog.providers, catalog.modelsById);
    const current = config(context).provider;
    const placeholder = { label: t("providerPlaceholder"), description: "", detail: "", provider: { id: "" }, enabled: false };
    const pick = await vscode.window.showQuickPick(
      list.map((provider) => ({ label: provider.name, description: provider.id, detail: provider.api, provider, enabled: Boolean(provider.id) })),
      {
        title: t("DualTran — AI provider"),
        placeHolder: t("pickProviderPlaceholder"),
        matchOnDescription: true,
        matchOnDetail: true,
        // The empty row is the one VS Code settings shows as "Select a provider":
        // it is shown only while unconfigured, never enabled, never chosen.
        items: current ? undefined : [placeholder],
      }
    );
    if (!pick || !pick.provider.id) return;
    // Step one: the provider decides the endpoint (a user may still edit it afterwards).
    await applyProviderPick(context, pick.provider, catalog);

    // Step two: that provider's models, in the same alphabetical order. The
    // model step writes ai.model only — an endpoint edited in between stays.
    const modelStep = pickModelStep({ provider: pick.provider.id, catalog });
    if (modelStep.disabled) return;
    const modelPick = await vscode.window.showQuickPick(
      modelStep.options.map((model) => ({ label: model.label, description: model.value })),
      {
        title: t("pickModelTitle"),
        placeHolder: modelStep.placeholder,
        matchOnDescription: true,
      }
    );
    if (!modelPick) {
      if (modelStep.options.length === 0) {
        return void vscode.window.showInformationMessage(t("DualTran: {0} — set a model", pick.provider.name));
      }
      return;
    }
    await updateAi(context, { model: modelPick.description });
    vscode.window.showInformationMessage(t("DualTran: {0} — {1}", pick.provider.name, modelPick.description));
  });

  cmd("dualtran.refreshProviders", async () => {
    await fs.rm(catalogPath(context), { force: true });
    catalogueState = null;
    const state = await ensureCatalogue(context);
    if (state.error && state.source === "bundled") {
      vscode.window.showErrorMessage(t("DualTran: catalogue refresh failed — {0}", state.error));
    } else {
      vscode.window.showInformationMessage(t("DualTran: {0} providers loaded.", state.data.providers.length));
    }
  });

  // E2E seam: the host tests cannot type into a secret prompt, and SecretStorage
  // lives on the extension context. Registered only when the test harness sets
  // DT_E2E, so production never sees it.
  if (process.env.DT_E2E === "1") {
    cmd("dualtran.__e2e.setApiKey", async (key) => {
      await context.secrets.store("dualtran.aiKey", String(key || "e2e-key"));
    });
    // AI settings left the settings schema in 0.2.1; the host test writes them
    // through the same helper the panel uses.
    cmd("dualtran.__e2e.setAi", async (patch) => {
      await updateAi(context, patch || {});
      paintPrimary(context);
    });
    cmd("dualtran.__e2e.aiState", async () => aiSettings(context));
    cmd("dualtran.__e2e.settingsState", async () => {
      const state = catalogueState || snapshotCatalogue();
      return {
        open: Boolean(settingsPanel),
        visible: Boolean(settingsPanel && settingsPanel.visible),
        title: settingsPanel ? settingsPanel.title : "",
        source: state.source,
        providers: state.data.providers.length,
        hasSentinel: state.data.providers.some((provider) => provider.id === "e2e-sentinel"),
      };
    });
  }

  cmd("dualtran.setApiKey", async () => {
    const entered = await vscode.window.showInputBox({
      title: t("DualTran — AI API key"),
      prompt: t("Stored in SecretStorage (OS keychain)."),
      password: true,
      ignoreFocusOut: true,
    });
    if (entered) {
      await context.secrets.store("dualtran.aiKey", entered);
      vscode.window.showInformationMessage(t("DualTran: API key saved."));
    }
  });

  // The Escape keybinding is scoped to `dualtran.ghostVisible` (package.json), so
  // a closed document must release it: otherwise Escape in the editor would keep
  // running a DualTran command that has nothing left to clear.
  if (typeof vscode.workspace.onDidCloseTextDocument === "function") {
    context.subscriptions.push(
      vscode.workspace.onDidCloseTextDocument((doc) => {
        if (ghostDocuments.delete(doc.uri.toString())) void publishGhostContext();
      })
    );
  }
  // A reload can leave the key set from a previous run in the same window.
  void publishGhostContext();
}

function deactivate() {
  ghostDocuments.clear();
  if (ghost) ghost.dispose();
  if (status) status.dispose();
}

module.exports = {
  activate,
  deactivate,
  normalizeTargetLanguage,
  renderSettingsHtml,
  LANGUAGES,
  TARGET_CODES,
  configDefaults,
  aiSettings,
  ensureAiReady,
  reportTranslateError,
  handleSettingsMessage,
  settingsModel,
  updateAi,
  migrateAiSettings,
  resolveProvider,
  providerApi,
  pickModelStep,
};
