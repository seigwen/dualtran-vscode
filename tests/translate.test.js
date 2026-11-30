const test = require("node:test");
const assert = require("node:assert");
const { chunk, parseGoogle, google, ai, translate } = require("../src/translate");
const { __setCoreLoader, extractTranslation } = require("../src/ai-client");

test("chunk keeps short text whole", () => {
  assert.deepStrictEqual(chunk("Hello world.", 1800), ["Hello world."]);
});

test("chunk splits long text on sentence boundaries and loses nothing", () => {
  const text = "This is a sentence. ".repeat(200);
  const parts = chunk(text, 1800);
  assert.ok(parts.length >= 2);
  for (const p of parts) assert.ok(p.length <= 1800, "chunk too large: " + p.length);
  assert.strictEqual(parts.join(""), text);
});

test("parseGoogle joins the translated segments", () => {
  const data = [[["你好世界", "Hello world", null, null, 10], ["再见", "Bye"]], null, "en"];
  assert.strictEqual(parseGoogle(data), "你好世界再见");
  assert.strictEqual(parseGoogle(null), "");
});

test("google sends one request per chunk and encodes the text", async () => {
  const calls = [];
  const fakeFetch = async (url) => {
    calls.push(url);
    return { ok: true, json: async () => [[["X", "x"]]] };
  };
  const out = await google("a. b.", "auto", "zh-CN", fakeFetch);
  assert.strictEqual(calls.length, 1);
  assert.ok(calls[0].includes("tl=zh-CN"));
  assert.ok(calls[0].includes("q=a.%20b."));
  assert.strictEqual(out, "X");
});

test("google surfaces HTTP failures", async () => {
  await assert.rejects(
    () => google("x", "auto", "en", async () => ({ ok: false, status: 429 })),
    /HTTP 429/
  );
});

test("google retries with the browser client id when gtx is rate-limited", async () => {
  const { __resetGoogleClient } = require("../src/translate");
  __resetGoogleClient();
  const clients = [];
  const fakeFetch = async (url) => {
    const client = new URL(url).searchParams.get("client");
    clients.push(client);
    if (client === "gtx") return { ok: false, status: 429, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => [[["你好", "hello"]]] };
  };
  assert.strictEqual(await google("hello", "auto", "zh-CN", fakeFetch), "你好");
  assert.deepStrictEqual(clients, ["gtx", "dict-chrome-ex"], "one retry with the id browsers use");
});

test("google marks an unreachable network so the command can offer settings", async () => {
  const { __resetGoogleClient } = require("../src/translate");
  __resetGoogleClient();
  await assert.rejects(
    () =>
      google("x", "auto", "en", async () => {
        throw new Error("fetch failed");
      }),
    (error) => error.code === "NETWORK" && /could not be reached/.test(error.message)
  );
  await assert.rejects(
    () => google("x", "auto", "en", async () => ({ ok: false, status: 429 })),
    (error) => error.code === "RATE_LIMITED"
  );
});

/** A stand-in for @dualtran/core: records the request, answers with `reply`. */
function fakeCore({ reply = "<译泽>译文</译泽>", errors = [], onCall } = {}) {
  let call = 0;
  return {
    codeToLanguageNameInEnglish: (code) => ({ "zh-CN": "Chinese (Simplified)", en: "English" }[code] || code),
    buildTranslationMessages: ({ content, targetLanguageName }) => ({
      system: `You are a professional translation engine. Translate into ${targetLanguageName}. [${content}]`,
      assistant: "I understand. Please give me the text.",
    }),
    async streamChat(request) {
      if (onCall) onCall(request, call);
      const failure = errors[call];
      call += 1;
      if (failure) return { totalChunks: 0, streamError: failure };
      request.onChunk(reply);
      return { totalChunks: 1, streamError: null };
    },
    formatAiError: (error) => ({ message: error && error.message ? error.message : String(error) }),
  };
}

test("ai refuses an empty provider before any core or network call", async () => {
  let called = 0;
  __setCoreLoader(async () => {
    called += 1;
    return fakeCore();
  });
  await assert.rejects(() => ai("x", "auto", "en", { provider: "", model: "m", key: "k" }), /choose an ai provider/i);
  assert.strictEqual(called, 0, "the unconfigured state must not load the core");
  await assert.rejects(() => ai("x", "auto", "en", { provider: "openai", model: "m" }), /API key/);
});

test("ai builds the shared core prompt and sends the provider, model and endpoint", async () => {
  let request;
  __setCoreLoader(async () => fakeCore({ onCall: (value) => (request = value) }));
  const catalogue = {
    providers: [{ id: "anthropic", name: "Anthropic", api: "", npm: "@ai-sdk/anthropic", models: [] }],
    modelsById: {},
  };
  const out = await ai("hello", "auto", "zh-CN", {
    provider: "anthropic",
    endpoint: "https://api.anthropic.com/v1",
    model: "claude-sonnet-4-5",
    key: "k",
    reasoning: "minimal",
    catalogue,
  });
  assert.strictEqual(out, "译文");
  assert.strictEqual(request.provider, "anthropic");
  assert.strictEqual(request.model, "claude-sonnet-4-5");
  assert.strictEqual(request.apiKey, "k");
  assert.strictEqual(request.reasoningDepth, "minimal");
  assert.strictEqual(request.extra.baseURL, "https://api.anthropic.com/v1");
  assert.deepStrictEqual(request.messages.map((message) => message.role), ["system", "assistant", "user"]);
  assert.match(request.messages[0].content, /Chinese \(Simplified\)/);
  assert.strictEqual(request.messages[2].content, "<译泽>hello</译泽>");
  // The core picks the dialect from the provider's npm, so the catalogue must reach it.
  const providers = await request.store.getProvidersData();
  assert.strictEqual(providers.anthropic.npm, "@ai-sdk/anthropic");
});

test("ai returns a plain answer when the model skips the tags", async () => {
  __setCoreLoader(async () => fakeCore({ reply: "  直接回答  " }));
  const out = await ai("hello", "auto", "zh-CN", { provider: "openai", model: "m", key: "k" });
  assert.strictEqual(out, "直接回答");
});

test("extractTranslation joins tagged segments and tolerates a truncated stream", () => {
  assert.strictEqual(extractTranslation("<译泽>一</译泽><译泽>二</译泽>"), "一二");
  assert.strictEqual(extractTranslation("<译泽>半截"), "半截");
  assert.strictEqual(extractTranslation("plain"), "plain");
});

test("a provider that rejects the reasoning parameter gets one retry without it", async () => {
  const depths = [];
  __setCoreLoader(async () =>
    fakeCore({
      errors: [{ message: "400 reasoning effort is not supported by this model" }],
      onCall: (request) => depths.push(request.reasoningDepth),
    })
  );
  const out = await ai("hello", "auto", "en", { provider: "openai", model: "m", key: "k", reasoning: "high" });
  assert.strictEqual(out, "译文");
  assert.deepStrictEqual(depths, ["high", ""], "one retry, without the parameter");
});

test("an unrelated provider error surfaces the core's message and is not retried", async () => {
  let calls = 0;
  __setCoreLoader(async () =>
    fakeCore({
      errors: [{ message: "401 Invalid or missing API key" }],
      onCall: () => (calls += 1),
    })
  );
  await assert.rejects(
    () => ai("hello", "auto", "en", { provider: "openai", model: "m", key: "k", reasoning: "high" }),
    /401 Invalid or missing API key/
  );
  assert.strictEqual(calls, 1, "an unrelated failure must not be retried");
});

test("translate routes by engine", async () => {
  const fakeFetch = async () => ({ ok: true, json: async () => [[["G"]]] });
  assert.strictEqual(await translate("x", { engine: "google", targetLanguage: "en", fetch: fakeFetch }), "G");
  await assert.rejects(() => translate("x", { engine: "ai", targetLanguage: "en", ai: { provider: "openai" } }), /API key/);
});
