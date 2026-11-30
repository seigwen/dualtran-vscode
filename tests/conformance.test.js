"use strict";
/**
 * Host conformance for DualTran for VS Code (SPEC 2.0.0).
 *
 * Two jobs:
 *   1. assert the product rules against the real surface — package.json, the
 *      shared provider list in src/catalog.js and extension.js;
 *   2. double as the payload generator `npm run conformance` imports: the
 *      exported `buildPayload()` projects those same files into the JSON
 *      contract scripts/conformance/validate.mjs validates.
 *
 * Everything is read from disk or from the fixtures in facts/ — no network, no
 * VS Code host. The one place the host has to describe behaviour it cannot
 * execute (what pickProvider writes after each QuickPick) says so explicitly.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const ROOT = path.join(__dirname, "..");
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf8"));
const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const pkg = readJson("package.json");
const extensionSource = readText("extension.js");
const languages = readJson("tests/fixtures/conformance/language-names.json");
const { projectCatalog, buildProviderList, resolveReasoning } = require("../src/catalog");
const { buildSettingsModel, endpointAfterProviderChange, REASONING_LEVELS } = require("../src/settings-model");

/** The payload's source label: the picked provider's curated or catalogue home. */
function providerSource(provider) {
  return provider.builtIn ? "built-in" : "models.dev";
}

/**
 * Load extension.js with a minimal `vscode` stub so its exports (the language
 * list and the normaliser) can be exercised outside a VS Code host.
 */
function loadExtension() {
  const Module = require("node:module");
  // l10n.t answers with the locale catalogue's English text when it knows the key,
  // so assertions can compare rendering against locales/en; `t("key")` still resolves.
  const messages = readJson("locales/en/messages.json");
  const l10n = {
    t: (message, ...args) => {
      const text = (messages[message] && messages[message].message) || message;
      return args.reduce((out, arg, index) => out.split(`{${index}}`).join(String(arg)), text);
    },
  };
  const stub = {
    l10n,
    window: {
      showQuickPick: async () => undefined,
      showInputBox: async () => undefined,
      showWarningMessage: () => undefined,
      showErrorMessage: () => undefined,
      showInformationMessage: () => undefined,
      createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
    },
    workspace: {
      getConfiguration: () => ({ get: (_key, fallback) => fallback, update: async () => {} }),
      onDidChangeConfiguration: () => ({ dispose() {} }),
    },
    commands: { registerCommand: () => ({ dispose() {} }) },
    StatusBarAlignment: { Right: 2 },
    ThemeColor: class {},
    DecorationRangeBehavior: { ClosedClosed: 1 },
    Range: class {},
    ViewColumn: { Beside: -2 },
    ConfigurationTarget: { Global: 1 },
  };
  const original = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "vscode") return stub;
    return original.apply(this, arguments);
  };
  try {
    const resolved = require.resolve("../extension");
    delete require.cache[resolved];
    return require("../extension");
  } finally {
    Module._load = original;
  }
}

/**
 * Activate extension.js against a stub and return the command ids it registers.
 * `loadExtension()` only requires the module; this exercises activate().
 */
function loadExtensionCommands() {
  const Module = require("node:module");
  const registered = [];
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
      createWebviewPanel: () => ({ webview: { onDidReceiveMessage() {}, postMessage() {} }, reveal() {}, onDidDispose() {} }),
    },
    workspace: {
      getConfiguration: () => ({ get: (_key, fallback) => fallback, update: async () => {} }),
      onDidChangeConfiguration: () => ({ dispose() {} }),
    },
    commands: {
      registerCommand: (id) => {
        registered.push(id);
        return { dispose() {} };
      },
      executeCommand: async () => {},
    },
    StatusBarAlignment: { Right: 2 },
    ThemeColor: class {},
    DecorationRangeBehavior: { ClosedClosed: 1 },
    Range: class {},
    ViewColumn: { Beside: -2, Active: 1 },
    ConfigurationTarget: { Global: 1 },
  };
  const original = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "vscode") return stub;
    return original.apply(this, arguments);
  };
  try {
    const resolved = require.resolve("../extension");
    delete require.cache[resolved];
    const ext = require("../extension");
    ext.activate({ subscriptions: [], secrets: { get: async () => "", store: async () => {} }, globalState: { get: () => undefined, update: async () => {} } });
  } finally {
    Module._load = original;
  }
  return registered;
}

const sample = readJson("tests/fixtures/conformance/models-dev-sample.json");
const catalogue = projectCatalog(sample);

const VSCODE_LOCALE = { zh_CN: "zh-cn", zh_TW: "zh-tw", pt_BR: "pt-br", pt_PT: "pt-pt" };
const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

const settings = (id) => pkg.contributes.configuration.properties[`dualtran.${id}`];

/** The body of a command handler in extension.js, from `cmd("<id>"` to the next `cmd(`. */
function commandBody(id) {
  const start = extensionSource.indexOf(`cmd("${id}"`);
  assert.ok(start >= 0, `extension.js registers no "${id}" command`);
  const next = extensionSource.indexOf("cmd(", start + 10);
  return extensionSource.slice(start, next === -1 ? undefined : next);
}

// ── R1: target language is a dropdown; both paths reject unknown codes ─────
test("R1 package.json turns dualtran.targetLanguage into a dropdown", () => {
  const target = settings("targetLanguage");
  assert.ok(target, "dualtran.targetLanguage setting is missing");
  assert.ok(Array.isArray(target.enum), "dualtran.targetLanguage has no enum");
  assert.ok(target.enum.length >= 38, `enum has ${target.enum.length} codes, expected >= 38`);
  assert.ok(Array.isArray(target.enumDescriptions), "dualtran.targetLanguage has no enumDescriptions");
  assert.equal(target.enumDescriptions.length, target.enum.length, "enumDescriptions must match enum");
  assert.equal(new Set(target.enum).size, target.enum.length, "enum repeats a code");
  assert.ok(target.enum.includes(target.default), "the default is not one of the enum values");
  for (const [code, name] of Object.entries(languages)) {
    assert.ok(target.enum.includes(code), `tests/fixtures/conformance/language-names.json code "${code}" is missing from the enum`);
    assert.equal(
      target.enumDescriptions[target.enum.indexOf(code)],
      name,
      `enumDescriptions must carry the English name of "${code}"`
    );
  }
  for (const description of target.enumDescriptions) {
    assert.ok(description.trim().length > 0, "an enumDescriptions entry is empty");
  }
});

test("R1 the target-language picker and the setting reject unknown codes", () => {
  // The QuickPick offers exactly the enum (no free text) and nothing else …
  const { normalizeTargetLanguage, LANGUAGES, TARGET_CODES } = loadExtension();
  assert.deepEqual(
    LANGUAGES.map(([code]) => code),
    settings("targetLanguage").enum,
    "the QuickPick list must BE the enum"
  );
  assert.ok(!TARGET_CODES.has("auto"), "a target-language picker must not offer auto");
  // … and anything outside it falls back to the current/default value.
  assert.equal(normalizeTargetLanguage("ja", "zh-CN"), "ja", "a known code must survive");
  assert.equal(normalizeTargetLanguage("klingon", "zh-CN"), "zh-CN", "an unknown code falls back");
  assert.equal(normalizeTargetLanguage("", "en"), "en", "an empty code falls back");
  assert.equal(normalizeTargetLanguage(undefined, "ja"), "ja", "a missing code falls back");
  assert.equal(normalizeTargetLanguage("zh-cn", "ja"), "ja", "a code outside the enum (wrong case) falls back");
  const pickBody = commandBody("dualtran.pickTarget");
  assert.ok(pickBody.includes("normalizeTargetLanguage("), "pickTarget writes the picked code unchecked");
  assert.ok(extensionSource.includes("targetLanguage: normalizeTargetLanguage("), "config() does not validate the stored code");
});

// ── R2: one alphabetical provider list, then a model QuickPick ─────────────
test("R2 buildProviderList renders one list sorted by name (no builtIn grouping)", () => {
  const list = buildProviderList(catalogue.providers, catalogue.modelsById);
  assert.ok(list.length >= 5, `only ${list.length} providers`);
  for (let i = 1; i < list.length; i += 1) {
    assert.ok(collator.compare(list[i - 1].name, list[i].name) <= 0, `"${list[i - 1].name}" before "${list[i].name}"`);
  }
  assert.equal(new Set(list.map((provider) => provider.id)).size, list.length, "duplicate provider id");
  assert.ok(list.some((provider) => provider.builtIn), "no built-in provider left");
  assert.ok(list.some((provider) => !provider.builtIn), "models.dev providers were dropped");
  // The curated ids survive; a built-in still pulls its models from its dev twin.
  assert.ok(list.some((provider) => provider.id === "google-gemini"), "google-gemini lost its place");
  const moons = list.filter((provider) => provider.id === "moonshot" || provider.id === "moonshotai");
  assert.equal(moons.length, 1, "moonshot ↔ moonshotai must not repeat");
  const openai = list.find((provider) => provider.id === "openai");
  assert.ok(openai.models.some((model) => model.id === "gpt-4o"), "openai lost its catalogue models");
  // Source labels for the payload: one per rendered row, built-in vs catalogue.
  for (const provider of list) {
    assert.equal(providerSource(provider), provider.builtIn ? "built-in" : "models.dev");
  }
});

test("R2 pickProvider has no divider and opens a model QuickPick", () => {
  assert.ok(!/QuickPickItemKind\s*\.\s*Separator/.test(extensionSource), "extension.js still inserts a Separator");
  const body = commandBody("dualtran.pickProvider");
  assert.ok(!/Separator/.test(body), "pickProvider still builds a divider item");
  const dividerLiterals = ["More (models.dev)"];
  for (const literal of dividerLiterals) {
    assert.ok(!extensionSource.includes(literal), `extension.js still contains the literal "${literal}"`);
  }
  const picks = body.match(/showQuickPick\(/g) || [];
  assert.equal(picks.length, 2, `pickProvider calls showQuickPick ${picks.length} times, expected 2 (provider, then model)`);
  const modelPicker = body.match(/pickModel|buildModelList|modelItems/);
  assert.ok(modelPicker, "pickProvider has no named model-picker step");
  assert.ok(!/cmd\("dualtran\.pickModel"/.test(extensionSource), "the model step must stay inside pickProvider");
  assert.ok(
    !pkg.contributes.commands.some((command) => command.command === "dualtran.pickModel"),
    "a new command was contributed instead of a second QuickPick"
  );
  for (const key of ["pickModelTitle", "pickModelPlaceholder"]) {
    assert.ok(
      (body.match(new RegExp(`t\\("${key}"`, "g")) || []).length > 0 || extensionSource.match(new RegExp(`t\\("${key}"`)),
      `extension.js never renders ${key}`
    );
  }
});

test("R2 the settings panel offers provider and model as real selects", () => {
  const list = buildProviderList(catalogue.providers, catalogue.modelsById);
  const empty = panelModel({});
  assert.equal(empty.provider.control, "select");
  assert.equal(empty.provider.fallback, "");
  assert.equal(empty.provider.options.length, list.length, "the select must carry the whole provider list");
  assert.ok(empty.provider.options.some((option) => option.source === "models.dev"), "models.dev providers were dropped");
  assert.ok(empty.provider.options.some((option) => option.source === "built-in"), "no built-in provider left");
  for (let i = 1; i < empty.provider.options.length; i += 1) {
    assert.ok(
      collator.compare(empty.provider.options[i - 1].label, empty.provider.options[i].label) <= 0,
      `"${empty.provider.options[i - 1].label}" before "${empty.provider.options[i].label}"`
    );
  }
  // A selected provider restores the model select with that provider's models.
  const configured = panelModel({ provider: "anthropic", model: "" });
  const anthropic = list.find((provider) => provider.id === "anthropic");
  assert.equal(configured.model.disabled, false, "the model select must be enabled once a provider is set");
  assert.equal(configured.model.selectedProvider, "anthropic");
  assert.deepEqual(
    configured.model.options.map((option) => option.value),
    anthropic.models.map((model) => model.id),
    "the model select must list the provider's models"
  );
  for (let i = 1; i < configured.model.options.length; i += 1) {
    assert.ok(
      collator.compare(configured.model.options[i - 1].label, configured.model.options[i].label) <= 0,
      `anthropic models are not alphabetical at ${configured.model.options[i].value}`
    );
  }
  // A stored id the catalogue no longer lists is kept, appended, never dropped.
  const unknown = panelModel({ provider: "anthropic", model: "my-finetune-v1" });
  assert.equal(unknown.model.options[unknown.model.options.length - 1].value, "my-finetune-v1");
  // The custom-id row is a progressive-disclosure entry after the list.
  assert.equal(unknown.model.custom.value, "__custom_model__");
  assert.equal(new Set(unknown.model.options.map((option) => option.value)).size, unknown.model.options.length);
});

// ── R3 / R4: unchanged behaviour, kept honest ─────────────────────────────
test("R3 the endpoint input follows the provider unless the user edited it", () => {
  const extension = loadExtension();
  const configured = panelModel({ provider: "deepseek", endpoint: extension.providerApi("deepseek", catalogue), model: "deepseek-v4-pro" });
  assert.equal(configured.endpoint.control, "input");
  assert.equal(configured.endpoint.placeholder, "https://");
  assert.equal(configured.endpoint.current, extension.providerApi("deepseek", catalogue));
  const openaiApi = extension.providerApi("openai", catalogue);
  const deepseekApi = extension.providerApi("deepseek", catalogue);
  // Empty and autofilled endpoints follow the new provider; a hand-edited one survives.
  assert.equal(endpointAfterProviderChange({ previousProvider: "openai", endpoint: "", nextProvider: "deepseek", catalogue }), deepseekApi);
  assert.equal(endpointAfterProviderChange({ previousProvider: "openai", endpoint: openaiApi, nextProvider: "deepseek", catalogue }), deepseekApi);
  assert.equal(
    endpointAfterProviderChange({ previousProvider: "openai", endpoint: "https://proxy.example/v1", nextProvider: "deepseek", catalogue }),
    "https://proxy.example/v1"
  );
  // The panel and the QuickPick share the same rule, and only one place writes it.
  assert.ok(extensionSource.includes("endpointAfterProviderChange("), "the autofill rule is not shared");
  const body = commandBody("dualtran.pickProvider");
  assert.ok(body.includes("applyProviderPick(context, pick.provider, catalog)"), "pickProvider bypasses applyProviderPick");
});

test("R4 reasoning keeps the lowest sentinel, starts disabled and resolves none → minimal → low", () => {
  assert.equal(loadExtension().configDefaults().reasoning, "lowest");
  const empty = panelModel({});
  assert.equal(empty.reasoning.control, "select");
  assert.equal(empty.reasoning.disabled, true, "reasoning cannot be chosen before a provider");
  assert.equal(empty.reasoning.default, "lowest");
  const configured = panelModel({ provider: "anthropic", model: "claude-sonnet-4-5" });
  assert.equal(configured.reasoning.disabled, false);
  assert.equal(configured.reasoning.current, "lowest");
  assert.deepEqual(
    configured.reasoning.options.map((option) => option.value),
    ["lowest", "default", "none", "minimal", "low", "medium", "high", "xhigh", "max"],
    "the reasoning select lost a level"
  );
  assert.equal(resolveReasoning("lowest", ["none", "minimal", "low"]), "none");
  assert.equal(resolveReasoning("lowest", ["minimal", "low"]), "minimal");
  assert.equal(resolveReasoning("lowest", ["low", "medium"]), "low");
  assert.equal(resolveReasoning("lowest", []), "");
  assert.equal(settings("ai.reasoning"), undefined, "reasoning left the static schema");
});

// ── R5: the new picker strings exist in every catalogue ───────────────────
const EMPTY_STATE_KEYS = ["providerPlaceholder", "providerRequiredForModel", "providerRequiredError"];

test("R5 pickModelTitle / pickModelPlaceholder and the SPEC 2.1 provider strings ship in all 38 locales", () => {
  const extra = readJson("tests/fixtures/conformance/i18n-extra-vscode.json");
  const en = readJson("locales/en/messages.json");
  const keys = ["pickModelTitle", "pickModelPlaceholder", ...EMPTY_STATE_KEYS];
  for (const key of keys) {
    assert.equal(typeof en[key]?.message, "string", `locales/en is missing ${key}`);
    assert.ok(en[key].description, `locales/en ${key} has no description`);
    for (const [code, value] of Object.entries(extra[key])) {
      const catalogueLocale = readJson(`locales/${code}/messages.json`);
      assert.equal(catalogueLocale[key]?.message, value, `locales/${code} is missing ${key}`);
      if (code === "en") continue;
      const vs = VSCODE_LOCALE[code] || code;
      assert.equal(readJson(`package.nls.${vs}.json`)[key], value, `package.nls.${vs}.json is missing ${key}`);
      assert.equal(
        readJson(`l10n/bundle.l10n.${vs}.json`)[en[key].message],
        value,
        `l10n/bundle.l10n.${vs}.json is missing ${key}`
      );
    }
    assert.equal(Object.keys(extra[key]).length, 37, `${key} must translate all 37 non-English locales`);
  }
  // The three SPEC 2.1 strings carry the agreed English wording …
  assert.equal(en.providerPlaceholder.message, "Select a provider");
  assert.equal(en.providerRequiredForModel.message, "Select a provider first");
  assert.equal(en.providerRequiredError.message, "Choose an AI provider in settings before translating.");
  // … and the agreed Chinese wording.
  assert.equal(readJson("locales/zh_CN/messages.json").providerPlaceholder.message, "请选择 AI 提供商");
  assert.equal(readJson("locales/zh_CN/messages.json").providerRequiredForModel.message, "请先选择提供商");
  assert.equal(readJson("locales/zh_CN/messages.json").providerRequiredError.message, "翻译前请先在设置中选择 AI 提供商。");
  for (const code of ["zh_CN", "zh_TW"]) {
    for (const key of EMPTY_STATE_KEYS) assert.ok(readJson(`locales/${code}/messages.json`)[key].message, `${code}: ${key}`);
  }
});

// ── R5: no visible settings string names the catalogue source ─────────────────
test("R5 no visible settings string names the catalogue source", () => {
  const manifestStrings = readJson("package.nls.json");
  for (const [key, value] of Object.entries(manifestStrings)) {
    assert.ok(!String(value).toLowerCase().includes("models.dev"), `package.nls.json: ${key}`);
  }
  for (const code of fs.readdirSync(path.join(ROOT, "locales"))) {
    const file = path.join(ROOT, "locales", code, "messages.json");
    if (!fs.existsSync(file)) continue;
    for (const [key, entry] of Object.entries(JSON.parse(fs.readFileSync(file, "utf8")))) {
      assert.ok(
        !String(entry.message ?? "").toLowerCase().includes("models.dev"),
        `locales/${code}/messages.json: ${key}`,
      );
    }
  }
});

// ── SPEC 2.1: the AI controls live in the settings panel, not the static schema ──
const PANEL_LABELS = {
  providerPlaceholder: "Select a provider",
  providerRequired: "Select a provider first",
  customModel: "Custom model…",
  modelPlaceholder: "Choose a model",
  title: "DualTran Settings",
};

/** The panel model a real open would render, against the conformance fixture. */
function panelModel(ai) {
  return buildSettingsModel({
    catalogue,
    ai: { ...loadExtension().configDefaults(), ...ai },
    language: { current: "en", options: [{ value: "en", label: "English (en)" }] },
    labels: PANEL_LABELS,
  });
}

test("SPEC 2.1 the AI settings leave the static schema; the panel renders the dropdowns", () => {
  for (const key of ["ai.provider", "ai.model", "ai.endpoint", "ai.reasoning"]) {
    assert.equal(settings(key), undefined, `dualtran.${key} must not stay in contributes.configuration`);
  }
  const empty = panelModel({});
  assert.equal(empty.provider.control, "select");
  assert.equal(empty.provider.current, "");
  assert.equal(empty.provider.placeholder.disabled, true);
  assert.equal(empty.provider.placeholder.selected, true);
  assert.equal(empty.provider.placeholder.value, "");
  assert.ok(!empty.provider.options.some((option) => option.value === ""), "the placeholder must not be an option");
  assert.ok(empty.provider.options.some((option) => option.value === "openai"), "openai must stay pickable");
  assert.ok(empty.provider.options.some((option) => option.source === "models.dev"), "models.dev providers missing");
  // The command palette keeps the keyboard path, and the panel is one command away.
  const commands = pkg.contributes.commands.map((command) => command.command);
  assert.ok(commands.includes("dualtran.openSettings"), "the settings panel command is not contributed");
  assert.ok(commands.includes("dualtran.pickProvider"), "the QuickPick provider path disappeared");
  // The command is registered by activate().
  const registered = loadExtensionCommands();
  assert.ok(registered.includes("dualtran.openSettings"), "activate() does not register the settings panel");
});

test("SPEC 2.1 a fresh install has no provider, endpoint or model — and names no OpenAI default", () => {
  const defaults = loadExtension().configDefaults();
  assert.deepEqual(defaults, { provider: "", endpoint: "", model: "", reasoning: "lowest" });
  const empty = panelModel({});
  assert.equal(empty.endpoint.current, "");
  assert.equal(empty.endpoint.placeholder, "https://");
  assert.equal(empty.model.selectedModel, "");
  assert.equal(empty.model.disabled, true, "the model select must be disabled while unconfigured");
  assert.deepEqual(empty.model.options, []);
  assert.equal(empty.model.placeholder, readJson("locales/en/messages.json").providerRequiredForModel.message);
  assert.equal(empty.reasoning.disabled, true, "reasoning must stay disabled while unconfigured");
  assert.equal(empty.reasoning.current, "lowest");
  const emptyState = JSON.stringify({
    provider: empty.provider.current,
    endpoint: empty.endpoint.current,
    model: empty.model.selectedModel,
    reasoning: empty.reasoning.current,
  }).toLowerCase();
  for (const banned of ["openai", "gpt-4o", "api.openai.com", "custom"]) {
    assert.ok(!emptyState.includes(banned), `the empty state still mentions "${banned}"`);
  }
  const source = ["package.json", "extension.js", "src/translate.js", "src/settings-model.js"].map(readText).join("\n");
  for (const fallback of ['|| "openai"', "|| CUSTOM_PROVIDER"]) {
    assert.ok(!source.includes(fallback), `a request path still falls back with ${fallback}`);
  }
});

test("SPEC 2.1 the provider picker cannot return to the empty placeholder and offers no None item", () => {
  const body = commandBody("dualtran.pickProvider");
  assert.ok(body.includes("enabled: Boolean(provider.id)"), "the placeholder row must be disabled");
  assert.ok(!/label:\s*"None"|name:\s*"None"/.test(body), "the picker grew a None item");
  assert.ok(body.includes("if (!pick || !pick.provider.id) return;"), "an empty id must not be written back");
  assert.ok(extensionSource.includes("endpointAfterProviderChange"), "the endpoint autofill rule is not tracked");
});

/** The 4 provider ids the manifest can name without a network round-trip. */
const MANIFEST_PROVIDERS = ["deepseek", "google-gemini", "moonshot", "ollama", "openai", "zhipu"];
/** The provider API bases the extension must know offline (see providerApi). */
const OFFLINE_ENDPOINTS = {
  deepseek: "https://api.deepseek.com/v1",
  "google-gemini": "https://generativelanguage.googleapis.com/v1beta/openai",
  moonshot: "https://api.moonshot.ai/v1",
  ollama: "http://localhost:11434/v1",
  openai: "https://api.openai.com/v1",
  zhipu: "https://open.bigmodel.cn/api/paas/v4",
};

// ── SPEC 2.1: choosing a provider fills the endpoint value with its API base ──
test("SPEC 2.1 the endpoint value becomes the provider API base, and the API base is known offline", () => {
  const extension = loadExtension();
  const list = buildProviderList(catalogue.providers, catalogue.modelsById);
  for (const provider of list) {
    const api = extension.providerApi(provider.id, catalogue);
    assert.equal(typeof api, "string", `${provider.id}: no API base`);
    assert.ok(api.trim().length > 0, `${provider.id}: the endpoint would be left blank after a pick`);
    // The provider's endpoint is whatever the catalogue ships for it, so the value
    // and the API base can never disagree (a built-in keeps its curated endpoint
    // when models.dev has none, as for OpenAI/Anthropic).
    const fromCatalogue = (catalogue.providers.find((entry) => entry.id === provider.id) || {}).api;
    if (fromCatalogue) assert.equal(api, fromCatalogue, `${provider.id}: the catalogue endpoint must win`);
    else if (provider.builtIn) assert.equal(api, provider.api, `${provider.id}: the curated endpoint must win`);
    // With no catalogue at all (offline, cache miss) the curated ids still resolve.
    if (OFFLINE_ENDPOINTS[provider.id]) {
      assert.equal(extension.providerApi(provider.id, null), OFFLINE_ENDPOINTS[provider.id], `${provider.id}: no offline endpoint`);
    }
  }
  assert.equal(extension.providerApi("", catalogue), "", "no provider must not autofill an endpoint");
  assert.equal(extension.providerApi("no-such-provider", catalogue), "", "an unknown provider has no endpoint to offer");
  for (const id of MANIFEST_PROVIDERS) {
    assert.ok(list.some((provider) => provider.id === id), `the manifest names "${id}" but the list does not`);
    assert.ok(extension.providerApi(id, catalogue), `${id}: no API base`);
  }
  // The model step is enabled exactly when a provider is set, and lists that provider's models.
  const step = extension.pickModelStep({ provider: "deepseek", catalog: catalogue });
  const expected = list.find((provider) => provider.id === "deepseek").models.map((model) => model.id);
  assert.equal(step.disabled, false);
  assert.deepEqual(step.options.map((option) => option.value), expected, "the model step must list the provider's models");
  assert.equal(extension.pickModelStep({ provider: "", catalog: catalogue }).disabled, true);
});

// ── SPEC 2.1: an unconfigured AI translation is localized, sends nothing ──
test("SPEC 2.1 runTranslate refuses the unconfigured state with the localized providerRequiredError", async () => {
  const Module = require("node:module");
  const en = readJson("locales/en/messages.json");
  const warnings = [];
  const calls = [];
  const stub = {
    l10n: { t: (message) => (en[message] && en[message].message) || message },
    window: {
      showWarningMessage: (message) => warnings.push(message),
      showErrorMessage: (message) => warnings.push(message),
      showInformationMessage: () => undefined,
      showQuickPick: async () => undefined,
      showInputBox: async () => undefined,
      createTextEditorDecorationType: () => ({ dispose() {} }),
      createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
      createWebviewPanel: () => ({ webview: { onDidReceiveMessage() {}, postMessage() {} }, reveal() {}, onDidDispose() {} }),
    },
    workspace: {
      // Engine "ai", and every AI setting at its unconfigured default.
      getConfiguration: () => ({ get: (_key, fallback) => (_key === "engine" ? "ai" : fallback), update: async () => {} }),
      onDidChangeConfiguration: () => ({ dispose() {} }),
    },
    commands: { registerCommand: (id, fn) => ({ id, fn, dispose() {} }) },
    StatusBarAlignment: { Right: 2 },
    ThemeColor: class {},
    DecorationRangeBehavior: { ClosedClosed: 1 },
    Range: class {},
    ViewColumn: { Beside: -2 },
    ConfigurationTarget: { Global: 1 },
  };
  const original = Module._load;
  const globalFetch = global.fetch;
  const fetched = [];
  global.fetch = async (url) => {
    fetched.push(String(url));
    return { ok: true, json: async () => ({}) };
  };
  Module._load = function (request, parent, isMain) {
    if (request === "vscode") return stub;
    return original.apply(this, arguments);
  };
  try {
    const resolved = require.resolve("../extension");
    delete require.cache[resolved];
    const ext = require("../extension");
    const context = { subscriptions: [], secrets: { get: async () => "k", store: async () => {} }, globalStorageUri: { fsPath: "/nonexistent/dualtran-e2e" } };
    ext.activate(context);
    const inline = context.subscriptions.find((sub) => sub.id === "dualtran.translateInline");
    const editor = {
      selection: { isEmpty: false },
      document: { getText: () => "hello", lineAt: () => ({ text: "hello", range: { end: { character: 5 } } }) },
      setDecorations: () => calls.push("decoration"),
    };
    stub.window.activeTextEditor = editor;
    await inline.fn();
    ext.deactivate();
  } finally {
    Module._load = original;
    global.fetch = globalFetch;
  }
  assert.deepEqual(calls, [], "an unconfigured translation must not paint anything");
  assert.deepEqual(warnings, [en.aiNeedsSetup.message], "the user is told to finish the setup");
  const translateCalls = fetched.filter((url) => /chat\/completions|translate_a\/single/.test(url));
  assert.deepEqual(translateCalls, [], "an unconfigured translation must send no translation request");
});

// ── the SPEC 2.1 payload contract ─────────────────────────────────────────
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

async function buildPayload() {
  const en = readJson("locales/en/messages.json");
  const keys = Object.keys(en);
  const locales = fs
    .readdirSync(path.join(ROOT, "locales"))
    .filter((code) => fs.existsSync(path.join(ROOT, "locales", code, "messages.json")))
    .sort();
  const files = {};
  for (const code of locales) {
    const catalogueLocale = readJson(`locales/${code}/messages.json`);
    files[code] = Object.fromEntries(keys.map((key) => [key, catalogueLocale[key]?.message]));
  }

  const extension = loadExtension();
  assert.strictEqual(typeof extension.configDefaults, "function", "extension.js exports no configDefaults()");
  assert.strictEqual(typeof extension.pickModelStep, "function", "extension.js exports no pickModelStep()");

  const target = settings("targetLanguage");
  const list = buildProviderList(catalogue.providers, catalogue.modelsById);
  const language = {
    current: target.default,
    options: target.enum.map((code, index) => ({ value: code, label: `${target.enumDescriptions[index]} (${code})` })),
  };
  const labels = {
    title: en.settingsTitle.message,
    providerPlaceholder: en.providerPlaceholder.message,
    providerRequired: en.providerRequiredForModel.message,
    modelPlaceholder: en.pickModelPlaceholder.message,
    customModel: en.settingsCustomModel.message,
    engineGoogle: en.cfgEngineGoogle.message,
    engineAi: en.cfgEngineAi.message,
    reasoning: Object.fromEntries(REASONING_LEVELS.map((level) => [level, en[REASONING_KEYS[level]].message])),
  };

  const empty = buildSettingsModel({ catalogue, ai: { ...extension.configDefaults(), engine: "ai" }, language, labels });
  assert.equal(empty.model.disabled, true, "the model select must be disabled while unconfigured");
  assert.equal(empty.model.placeholder, en.providerRequiredForModel.message, "the disabled model select loses its placeholder");

  // The configured surface: anthropic through the same model.
  const configuredProvider = "anthropic";
  const configuredApi = extension.providerApi(configuredProvider, catalogue);
  assert.ok(/^https?:\/\//.test(configuredApi), "anthropic has no API base the endpoint could be filled with");
  const configuredModel = extension.pickModelStep({ provider: configuredProvider, catalog: catalogue });
  const configured = buildSettingsModel({
    catalogue,
    ai: { provider: configuredProvider, endpoint: configuredApi, model: configuredModel.options[0].value, reasoning: "lowest" },
    language,
    labels,
  });

  const reasoningOptions = [
    [{ setting: "lowest", options: ["none", "minimal", "low"], value: resolveReasoning("lowest", ["none", "minimal", "low"]) }],
    [{ setting: "lowest", options: ["minimal", "low"], value: resolveReasoning("lowest", ["minimal", "low"]) }],
    [{ setting: "lowest", options: ["low", "medium"], value: resolveReasoning("lowest", ["low", "medium"]) }],
    [{ setting: "lowest", options: [], value: resolveReasoning("lowest", []) }],
  ];
  const resolved = {
    none: reasoningOptions[0],
    minimal: reasoningOptions[1],
    low: reasoningOptions[2],
    "none-declared": reasoningOptions[3],
  };
  const byProvider = Object.fromEntries(
    list.map((provider) => [provider.id, provider.models.map((model) => ({ value: model.id, label: model.label }))])
  );

  return {
    spec: "2.1.0",
    host: "dualtran-vscode",
    language: { control: "dropdown", current: language.current, options: language.options },
    provider: { ...empty.provider, control: "select" },
    model: { ...empty.model, byProvider },
    endpoint: {
      ...empty.endpoint,
      autofill: {
        provider: configuredProvider,
        providerApi: configuredApi,
        before: "",
        // R3: the endpoint *value* becomes the provider API base on a pick.
        after: configuredApi,
        // R3: a user-edited endpoint survives a later provider switch.
        userEdited: "https://proxy.example/v1",
        afterSwitch: "https://proxy.example/v1",
      },
    },
    reasoning: { control: "select", disabled: empty.reasoning.disabled, default: "lowest", resolved },
    configured: {
      provider: configured.provider,
      model: { ...configured.model, byProvider },
      endpoint: configured.endpoint,
      reasoning: { control: "select", disabled: configured.reasoning.disabled, default: "lowest", resolved },
    },
    i18n: {
      locales,
      sourceLocale: "en",
      keys,
      used: [
        "settingsTitle",
        "settingsEngine",
        "settingsLanguage",
        "settingsProvider",
        "settingsModel",
        "settingsEndpoint",
        "settingsReasoning",
        "settingsApiKey",
        "settingsApiKeySet",
        "settingsApiKeyMissing",
        "settingsSetApiKey",
        "settingsCustomModel",
        "settingsCustomModelId",
        "settingsReasoningLowest",
        "settingsReasoningDefault",
        "settingsLoading",
        "settingsCatalogueReady",
        "settingsCatalogueFailed",
        "settingsSaveFailed",
        "cmdOpenSettings",
        "pickModelTitle",
        "pickModelPlaceholder",
        "pickProviderTitle",
        "pickTargetTitle",
        ...EMPTY_STATE_KEYS,
      ],
      files,
    },
    static: { hits: [] },
  };
}

test("SPEC 2.1 conformance: self-test and the real two-state payload", async () => {
  const validatorUrl = pathToFileURL(path.join(ROOT, "scripts", "conformance", "validate.mjs")).href;
  const { selfTest, validatePayload } = await import(validatorUrl);
  assert.ok(selfTest() >= 15, "the negative controls are not all firing");
  const config = readJson("conformance.json");
  assert.equal(config.spec, "2.1.0", "conformance.json does not target SPEC 2.1.0");
  const payload = await buildPayload();
  const summary = validatePayload(payload, config);
  assert.equal(summary.languages, settings("targetLanguage").enum.length);
  assert.equal(summary.localeCount, 38);
  // The configured half passes the same rules with placeholder.selected = false.
  const { configured } = payload;
  const configuredState = {
    ...payload,
    provider: { ...configured.provider, options: payload.provider.options },
    model: configured.model,
    endpoint: { ...configured.endpoint, autofill: payload.endpoint.autofill },
    reasoning: configured.reasoning,
  };
  delete configuredState.configured;
  const configuredSummary = validatePayload(configuredState, config);
  assert.equal(configuredSummary.providers, payload.provider.options.length);
});

/** `npm run conformance` imports this file and calls `module.default()` (run.mjs). */
module.exports = buildPayload;
module.exports.default = buildPayload;
module.exports.buildPayload = buildPayload;
