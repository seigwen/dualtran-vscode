// Loads extension.js against a stub of the `vscode` module: catches bad command ids,
// missing exports and activate-time crashes without needing a VS Code window.
const test = require("node:test");
const assert = require("node:assert");
const Module = require("node:module");
const path = require("node:path");

function stubVscode() {
  const commands = [];
  const handlers = new Map();
  const contexts = [];
  const subs = [];
  const vscode = {
    l10n: { t: (message) => message },
    window: {
      activeTextEditor: undefined,
      visibleTextEditors: [],
      createTextEditorDecorationType: () => ({ dispose() {} }),
      createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
      showWarningMessage() {}, showErrorMessage() {}, showInformationMessage() {},
      showQuickPick: async () => undefined,
      showInputBox: async () => undefined,
      createWebviewPanel: () => ({ webview: {}, reveal() {}, onDidDispose() {} }),
    },
    workspace: {
      getConfiguration: () => ({ get: (_k, d) => d, update: async () => {} }),
      onDidChangeConfiguration: () => ({ dispose() {} }),
    },
    commands: {
      registerCommand: (id, fn) => {
        commands.push(id);
        handlers.set(id, fn);
        const d = { dispose() {} };
        subs.push(d);
        return d;
      },
      executeCommand: async (id, ...args) => {
        if (id === "setContext") contexts.push(args);
      },
    },
    StatusBarAlignment: { Right: 2 },
    ThemeColor: class { constructor(c) { this.id = c; } },
    DecorationRangeBehavior: { ClosedClosed: 1 },
    Range: class { constructor(a, b, c, d) { Object.assign(this, { a, b, c, d }); } },
    ViewColumn: { Beside: -2 },
    ConfigurationTarget: { Global: 1 },
  };
  return { vscode, commands, handlers, contexts, subs };
}

test("extension registers every contributed command", () => {
  const stub = stubVscode();
  const original = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "vscode") return stub.vscode;
    return original.apply(this, arguments);
  };
  try {
    const ext = require(path.join(__dirname, "..", "extension.js"));
    const context = { subscriptions: [], secrets: { get: async () => "k", store: async () => {} } };
    ext.activate(context);
    const pkg = require(path.join(__dirname, "..", "package.json"));
    const declared = pkg.contributes.commands.map((c) => c.command);
    for (const id of declared) assert.ok(stub.commands.includes(id), "not registered: " + id);
    ext.deactivate();
  } finally {
    Module._load = original;
  }
});

// A keybinding whose command is not declared in contributes.commands never
// activates the extension: before activation there is no handler, so VS Code
// runs an unknown command — the "command 'dualtran.escape' not found" toast.
test("every contributed keybinding targets a declared command", () => {
  const pkg = require(path.join(__dirname, "..", "package.json"));
  const declared = new Set(pkg.contributes.commands.map((c) => c.command));
  for (const binding of pkg.contributes.keybindings || []) {
    assert.ok(declared.has(binding.command), `keybinding targets an undeclared command: ${binding.command}`);
  }
});

test("Escape is bound to clearInline and only while a ghost line is visible", () => {
  const pkg = require(path.join(__dirname, "..", "package.json"));
  const escape = (pkg.contributes.keybindings || []).find((binding) => binding.key === "escape");
  assert.ok(escape, "no Escape binding");
  assert.equal(escape.command, "dualtran.clearInline");
  assert.match(escape.when, /dualtran\.ghostVisible/, "Escape must be scoped to a visible ghost line");
  // The editor owns Escape while its own widgets are open: dismissing the
  // suggestion widget must never be routed into DualTran.
  for (const key of ["suggestWidgetVisible", "findWidgetVisible", "parameterHintsVisible"]) {
    assert.match(escape.when, new RegExp("!" + key + "\\b"), `Escape must not shadow ${key}`);
  }
});

test("translateInline arms Escape only while a ghost line is on screen", async () => {
  const stub = stubVscode();
  const ext = loadExtension(stub.vscode);
  const { context } = memoryContext();
  ext.activate(context);
  const painted = [];
  const editor = {
    selection: { isEmpty: false, end: { line: 0 } },
    document: {
      uri: { toString: () => "file:///demo.js" },
      getText: () => "hello",
      lineAt: () => ({ text: "hello", range: { end: { character: 5 } } }),
    },
    setDecorations: (_type, decorations) => painted.push(decorations.length),
  };
  stub.vscode.window.activeTextEditor = editor;
  stub.vscode.window.visibleTextEditors = [editor];
  const globalFetch = global.fetch;
  global.fetch = async () => ({ ok: true, status: 200, json: async () => [[["你好", "hello"]]] });
  try {
    await stub.handlers.get("dualtran.translateInline")();
  } finally {
    global.fetch = globalFetch;
  }
  assert.deepStrictEqual(painted, [1], "the ghost line is painted");
  assert.deepStrictEqual(stub.contexts.at(-1), ["dualtran.ghostVisible", true], "Escape is armed by the ghost");
  await stub.handlers.get("dualtran.clearInline")();
  assert.deepStrictEqual(painted.at(-1), 0, "clearInline removes the ghost");
  assert.deepStrictEqual(stub.contexts.at(-1), ["dualtran.ghostVisible", false], "Escape is released");
  ext.deactivate();
});

/** Load extension.js against a given vscode stub (fresh module each time). */
function loadExtension(vscodeStub) {
  const original = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "vscode") return vscodeStub;
    return original.apply(this, arguments);
  };
  try {
    const resolved = require.resolve(path.join(__dirname, "..", "extension.js"));
    delete require.cache[resolved];
    return require(resolved);
  } finally {
    Module._load = original;
  }
}

function memoryContext() {
  const store = new Map();
  return {
    store,
    context: {
      subscriptions: [],
      secrets: { get: async () => "", store: async () => {} },
      globalState: { get: (key) => store.get(key), update: async (key, value) => store.set(key, value) },
    },
  };
}

test("AI settings live in globalState and start unconfigured", async () => {
  const ext = loadExtension(stubVscode().vscode);
  const { context, store } = memoryContext();
  assert.deepStrictEqual(ext.configDefaults(), { provider: "", endpoint: "", model: "", reasoning: "lowest" });
  assert.deepStrictEqual(ext.aiSettings(context), ext.configDefaults());
  await ext.updateAi(context, { provider: "deepseek" });
  assert.equal(ext.aiSettings(context).provider, "deepseek");
  assert.equal(store.get("ai").provider, "deepseek", "the panel writes globalState, not settings.json");
  await ext.updateAi(context, { model: "deepseek-chat" });
  assert.equal(ext.aiSettings(context).provider, "deepseek", "a patch keeps the other keys");
  assert.equal(ext.aiSettings(context).model, "deepseek-chat");
});

test("migrateAiSettings imports the 0.2.0 settings.json values exactly once", async () => {
  const legacy = {
    "ai.provider": "zhipu",
    "ai.endpoint": "https://open.bigmodel.cn/api/paas/v4",
    "ai.model": "glm-4.6",
    "ai.reasoning": "high",
  };
  const vscodeStub = stubVscode().vscode;
  vscodeStub.workspace.getConfiguration = () => ({
    get: (key, fallback) => (key in legacy ? legacy[key] : fallback),
    update: async () => {},
  });
  const ext = loadExtension(vscodeStub);
  const { context } = memoryContext();
  await ext.migrateAiSettings(context);
  assert.deepStrictEqual(ext.aiSettings(context), {
    provider: "zhipu",
    endpoint: "https://open.bigmodel.cn/api/paas/v4",
    model: "glm-4.6",
    reasoning: "high",
  });
  // A later panel write must survive a second activation.
  await ext.updateAi(context, { provider: "deepseek" });
  await ext.migrateAiSettings(context);
  assert.equal(ext.aiSettings(context).provider, "deepseek");
});

test("a fresh install migrates nothing and keeps the empty state", async () => {
  const ext = loadExtension(stubVscode().vscode);
  const { context, store } = memoryContext();
  await ext.migrateAiSettings(context);
  assert.equal(store.has("ai"), false, "nothing to import on a fresh install");
  assert.deepStrictEqual(ext.aiSettings(context), ext.configDefaults());
});

test("the settings webview renders one parseable script and escapes the model", () => {
  const ext = loadExtension(stubVscode().vscode);
  const { buildSettingsModel } = require("../src/settings-model");
  const model = buildSettingsModel({
    catalogue: null,
    ai: { provider: "evil", model: "</script><script>alert(1)</script>" },
    language: { current: "en", options: [{ value: "en", label: "English (en)" }] },
    labels: {},
  });
  model.apiKey = { current: "Not set" };
  model.catalogue = { note: "" };
  const html = ext.renderSettingsHtml(model);
  assert.match(html, /Content-Security-Policy/, "the panel must carry a CSP");
  const scripts = html.match(/<script nonce="[^"]+">/g) || [];
  assert.equal(scripts.length, 1, "the panel must load exactly one inline script");
  const nonce = /<script nonce="([^"]+)">/.exec(html)[1];
  assert.ok(html.includes(`script-src 'nonce-${nonce}'`), "the CSP nonce and the script nonce disagree");
  const body = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)[1];
  new Function(body); // throws on a syntax error — the renderer must always parse
  // A hostile provider/model name cannot close the script element.
  assert.equal((html.match(/<\/script>/g) || []).length, 1, "the model broke out of the script tag");
});

test("t() resolves a catalogue key to its English text before handing it to l10n", () => {
  const seen = [];
  const vscodeStub = stubVscode().vscode;
  vscodeStub.l10n = { t: (message) => { seen.push(message); return message; } };
  const ext = loadExtension(vscodeStub);
  const { context } = memoryContext();
  ext.activate(context);
  ext.deactivate();
  // Activation paints the status bar through t("statusTranslateAction"): the l10n
  // bundle is keyed by English text, so the bare key must never reach it.
  assert.ok(seen.includes("Translate"), `l10n saw ${JSON.stringify(seen.slice(0, 4))}`);
  assert.ok(!seen.includes("statusTranslateAction"), "the catalogue key leaked into l10n.t");
});

test("a provider change from the panel writes the provider and autofills the endpoint", async () => {
  const ext = loadExtension(stubVscode().vscode);
  const { context } = memoryContext();
  const { snapshotCatalogue } = require("../src/catalog-data");
  const { providerApi } = require("../src/settings-model");
  const snapshot = snapshotCatalogue().data;
  await ext.handleSettingsMessage(context, { key: "provider", value: "deepseek" });
  assert.equal(ext.aiSettings(context).provider, "deepseek");
  assert.equal(
    ext.aiSettings(context).endpoint,
    providerApi("deepseek", snapshot),
    "the endpoint value follows the provider's API base"
  );

  // A hand-edited endpoint is not overwritten by the next provider switch.
  await ext.handleSettingsMessage(context, { key: "endpoint", value: "https://proxy.example/v1" });
  await ext.handleSettingsMessage(context, { key: "provider", value: "zhipu" });
  assert.equal(ext.aiSettings(context).provider, "zhipu");
  assert.equal(ext.aiSettings(context).endpoint, "https://proxy.example/v1");
});

test("model, reasoning and endpoint messages are validated before they are stored", async () => {
  const ext = loadExtension(stubVscode().vscode);
  const { context } = memoryContext();
  await ext.handleSettingsMessage(context, { key: "model", value: "  glm-4.6  " });
  assert.equal(ext.aiSettings(context).model, "glm-4.6", "the model id is trimmed");
  await ext.handleSettingsMessage(context, { key: "reasoning", value: "medium" });
  assert.equal(ext.aiSettings(context).reasoning, "medium");
  await ext.handleSettingsMessage(context, { key: "reasoning", value: "banana" });
  assert.equal(ext.aiSettings(context).reasoning, "lowest", "an unknown level falls back to the sentinel");
  await ext.handleSettingsMessage(context, { key: "nothing" });
  assert.equal(ext.aiSettings(context).provider, "", "an unknown key writes nothing");
});

test("an incomplete AI setup opens the settings panel instead of prompting for a key", async () => {
  const panels = [];
  const prompts = [];
  const vscodeStub = stubVscode().vscode;
  vscodeStub.window.createWebviewPanel = (...args) => {
    panels.push(args);
    return { webview: { onDidReceiveMessage() {}, postMessage() {} }, reveal() {}, onDidDispose() {}, title: args[1] };
  };
  vscodeStub.window.showInputBox = async () => {
    prompts.push(1);
    return "typed-key";
  };
  vscodeStub.workspace.getConfiguration = () => ({ get: (key, fallback) => (key === "engine" ? "ai" : fallback), update: async () => {} });
  const ext = loadExtension(vscodeStub);
  const { context } = memoryContext();
  context.globalStorageUri = { fsPath: path.join(require("node:os").tmpdir(), "dualtran-test-storage") };
  const globalFetch = global.fetch;
  global.fetch = async () => ({ ok: false, status: 503 });
  try {
    // No provider, no model, no key: the command must route to the panel.
    assert.equal(await ext.ensureAiReady(context), false);
    assert.equal(prompts.length, 0, "the translate path must never prompt for an API key");
    assert.equal(panels.length, 1, "the settings panel must open");
    assert.equal(panels[0][0], "dualtran.settings");
    // A configured provider but still no key is just as incomplete.
    await ext.updateAi(context, { provider: "openai", model: "gpt-4o-mini" });
    assert.equal(await ext.ensureAiReady(context), false);
    assert.equal(prompts.length, 0);
  } finally {
    global.fetch = globalFetch;
  }
});

test("a configured AI setup passes the readiness check", async () => {
  const vscodeStub = stubVscode().vscode;
  vscodeStub.workspace.getConfiguration = () => ({ get: (key, fallback) => (key === "engine" ? "ai" : fallback), update: async () => {} });
  const ext = loadExtension(vscodeStub);
  const { context } = memoryContext();
  context.secrets = { get: async () => "sk-test", store: async () => {} };
  await ext.updateAi(context, { provider: "openai", model: "gpt-4o-mini" });
  assert.equal(await ext.ensureAiReady(context), true);
});
