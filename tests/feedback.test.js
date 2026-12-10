/**
 * Feedback-channel gate (FEEDBACK SPEC 1.0.0, rules F1–F4).
 *
 * Loads the real extension against a `vscode` stub, runs the contributed
 * `dualtran.reportProblem` command and asserts what the user's browser would
 * receive. URL construction, the diagnostics red line, the locale matrix and
 * the shared validator (with its negative controls) are covered too.
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("node:module");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const pkg = require("../package.json");
const feedback = require("../src/feedback");

const KEYS = ["btnFeedback", "feedbackIntro", "feedbackOpenIssue", "feedbackSendEmail"];
const LOCALE_CODES = fs
  .readdirSync(path.join(ROOT, "locales"))
  .filter((name) => fs.existsSync(path.join(ROOT, "locales", name, "messages.json")));

function localeMessages(code) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, "locales", code, "messages.json"), "utf8"));
}

function stubVscode() {
  const handlers = new Map();
  const opened = [];
  const subs = [];
  const vscode = {
    version: "1.96.0",
    l10n: { t: (message) => message },
    env: { openExternal: async (uri) => opened.push(uri) },
    Uri: { parse: (value) => value },
    window: {
      activeTextEditor: undefined,
      visibleTextEditors: [],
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
      onDidCloseTextDocument: () => ({ dispose() {} }),
    },
    commands: {
      registerCommand: (id, fn) => {
        handlers.set(id, fn);
        const d = { dispose() {} };
        subs.push(d);
        return d;
      },
      executeCommand: async () => undefined,
    },
    StatusBarAlignment: { Right: 2 },
    ThemeColor: class {
      constructor(color) {
        this.id = color;
      }
    },
    DecorationRangeBehavior: { ClosedClosed: 1 },
    Range: class {},
    ViewColumn: { Beside: -2 },
    ConfigurationTarget: { Global: 1 },
  };
  return { vscode, handlers, opened };
}

function loadExtension(vscode) {
  const original = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "vscode") return vscode;
    return original.apply(this, arguments);
  };
  try {
    delete require.cache[require.resolve("../extension.js")];
    return require("../extension.js");
  } finally {
    Module._load = original;
  }
}

test("feedback destinations point at this repository and carry diagnostics (F2)", () => {
  const info = { version: pkg.version, hostVersion: "1.96.0", platform: "Linux" };
  const url = new URL(feedback.buildIssueUrl(info));
  assert.equal(`${url.origin}${url.pathname}`, `https://github.com/${feedback.FEEDBACK_REPO}/issues/new`);
  const body = url.searchParams.get("body") || "";
  assert.match(url.searchParams.get("title") || "", /VS Code/);
  assert.ok(body.includes("VS Code"));
  assert.ok(body.includes(pkg.version));
  assert.match(body, /platform/i);
  assert.ok(feedback.buildIssueUrl(info).length <= 1800);

  const mailto = new URL(feedback.buildMailtoUrl(info));
  assert.equal(mailto.protocol, "mailto:");
  assert.equal(mailto.pathname, feedback.FEEDBACK_EMAIL);
  assert.ok((mailto.searchParams.get("subject") || "").includes(pkg.version));
});

test("the prefill never carries a key or an endpoint (F4 red line)", () => {
  const clean = { version: pkg.version, platform: "Linux" };
  for (const needle of ["apiKey", "api_key", "Bearer ", "sk-live-abcdef123456"]) {
    assert.ok(!feedback.buildIssueUrl(clean).includes(needle));
    assert.ok(!feedback.buildMailtoUrl(clean).includes(needle));
  }
  // Only explicit scalars reach the diagnostics: no settings object exists to leak,
  // and the block itself never embeds a URL.
  assert.doesNotMatch(feedback.formatDiagnostics({ ...clean, platform: "Linux sk-live-abcdef123456" }), /https?:\/\//);
});

test("both locale keys exist in all 38 languages (F3)", () => {
  assert.equal(LOCALE_CODES.length, 38);
  for (const code of LOCALE_CODES) {
    const messages = localeMessages(code);
    for (const key of KEYS) {
      assert.ok(messages[key] && messages[key].message, `${code}:${key}`);
    }
    if (!/^zh|^ja/.test(code)) {
      const text = KEYS.map((key) => messages[key].message).join(" ");
      assert.doesNotMatch(text, /[\u4e00-\u9fff]/, code);
    }
  }
  assert.equal(localeMessages("zh_CN").btnFeedback.message, "反馈问题");
});

test("the command opens the GitHub form for the first choice (F1)", async () => {
  const stub = stubVscode();
  stub.vscode.window.showQuickPick = async (items) => items[0];
  const ext = loadExtension(stub.vscode);
  ext.activate({ subscriptions: [], secrets: { get: async () => "", store: async () => {} } });
  await stub.handlers.get("dualtran.reportProblem")();
  assert.equal(stub.opened.length, 1);
  assert.match(stub.opened[0], /^https:\/\/github\.com\/seigwen\/dualtran-vscode\/issues\/new\?/);
  ext.deactivate();
});

test("the second choice is the mailto fallback", async () => {
  const stub = stubVscode();
  stub.vscode.window.showQuickPick = async (items) => items[1];
  const ext = loadExtension(stub.vscode);
  ext.activate({ subscriptions: [], secrets: { get: async () => "", store: async () => {} } });
  await stub.handlers.get("dualtran.reportProblem")();
  assert.equal(stub.opened.length, 1);
  assert.match(stub.opened[0], /^mailto:seigwen@gmail\.com\?/);
  ext.deactivate();
});

test("the payload built from the real command validates, after the negative controls", async () => {
  const kit = await import("../scripts/feedback/validate.mjs");
  assert.equal(kit.feedbackSelfTest(), 6);
  const en = localeMessages("en");
  const t = (key) => en[key].message;
  const info = { version: pkg.version, hostVersion: "1.96.0", platform: "Linux" };
  const choices = feedback.feedbackChoices(t, info);
  const payload = {
    spec: kit.FEEDBACK_SPEC_VERSION,
    host: "dualtran-vscode",
    displayName: "VS Code",
    repo: feedback.FEEDBACK_REPO,
    email: feedback.FEEDBACK_EMAIL,
    version: pkg.version,
    entries: [{ kind: "command", label: t("btnFeedback"), labelKey: "btnFeedback", actions: 2 }],
    destinations: { issue: choices[0].target, mailto: choices[1].target },
    i18n: {
      localeCount: LOCALE_CODES.length,
      keys: KEYS,
      missing: LOCALE_CODES.filter((code) => KEYS.some((key) => !localeMessages(code)[key].message)),
    },
    platformLimits: [],
    silent: false,
  };
  assert.deepStrictEqual(kit.validateFeedback(payload), {
    host: "dualtran-vscode",
    entries: 1,
    locales: 38,
    issueLength: choices[0].target.length,
  });
});
