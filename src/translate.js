/**
 * translate.js — DualTran engines, framework-free and testable from Node.
 *
 * google(): the public gtx endpoint (CORS-enabled, no key, chunked at ~1.8k chars).
 * ai():     delegated to src/ai-client.js, i.e. to @dualtran/core, so every
 *           provider family the core supports (OpenAI, Anthropic, Google, …) works.
 *
 * An AI translation with no provider selected is a configuration error, not an
 * OpenAI call: ai() refuses before it touches the key or the network (SPEC 2.1).
 */
"use strict";

const { translateWithAi, providerRequiredError, PROVIDER_REQUIRED_MESSAGE } = require("./ai-client");

const GTX = "https://translate.googleapis.com/translate_a/single";
const MAX_CHUNK = 1800;

/** Split on sentence boundaries so each request stays under the endpoint's limit. */
function chunk(text, size) {
  const limit = size || MAX_CHUNK;
  const out = [];
  let buf = "";
  for (const part of text.split(/(?<=[.!?。！？\n])/)) {
    if ((buf + part).length > limit && buf) {
      out.push(buf);
      buf = part;
    } else {
      buf += part;
    }
  }
  if (buf) out.push(buf);
  return out.length ? out : [text];
}

/** The gtx reply is [[[translated, original, ...], ...], ...]; join the segments. */
function parseGoogle(data) {
  if (!Array.isArray(data) || !Array.isArray(data[0])) return "";
  return data[0].map((seg) => (Array.isArray(seg) ? seg[0] : "")).join("");
}

/**
 * Google rate-limits the `gtx` client id per IP (HTTP 429) while the
 * browser-extension id keeps working from the same address. Start with gtx and
 * remember a working switch for the rest of the session.
 */
let googleClient = "gtx";

function googleUrl(client, piece, sourceLang, targetLang) {
  return (
    `${GTX}?client=${client}&sl=${encodeURIComponent(sourceLang || "auto")}` +
    `&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(piece)}`
  );
}

/** @param {string} [fetchImpl] */
async function google(text, sourceLang, targetLang, fetchImpl) {
  const doFetch = fetchImpl || fetch;
  const parts = [];
  for (const piece of chunk(text, MAX_CHUNK)) {
    const ask = (client) => doFetch(googleUrl(client, piece, sourceLang, targetLang));
    let res;
    try {
      res = await ask(googleClient);
      if (res.status === 429 && googleClient !== "dict-chrome-ex") {
        googleClient = "dict-chrome-ex";
        res = await ask(googleClient);
      }
    } catch (error) {
      const failure = new Error("Google Translate could not be reached: " + (error && error.message ? error.message : error));
      failure.code = "NETWORK";
      failure.cause = error;
      throw failure;
    }
    if (!res.ok) {
      const failure = new Error("Google translation failed: HTTP " + res.status);
      failure.code = res.status === 429 ? "RATE_LIMITED" : "HTTP";
      failure.status = res.status;
      throw failure;
    }
    parts.push(parseGoogle(await res.json()));
  }
  return parts.join("\n");
}

/**
 * AI translation through the shared core. `cfg` is {provider, endpoint, model,
 * reasoning (resolved depth), key, catalogue}. The 400-retry safety net lives in
 * src/ai-client.js.
 */
async function ai(text, sourceLang, targetLang, cfg, fetchImpl) {
  return translateWithAi(text, targetLang, cfg, { fetch: fetchImpl });
}

async function translate(text, opts) {
  const o = opts || {};
  if (o.engine === "ai") return ai(text, o.sourceLanguage, o.targetLanguage, o.ai, o.fetch);
  return google(text, o.sourceLanguage, o.targetLanguage, o.fetch);
}

module.exports = {
  chunk,
  parseGoogle,
  /** Test seam: forget which client id last succeeded. */
  __resetGoogleClient: () => {
    googleClient = "gtx";
  },
  google,
  ai,
  translate,
  MAX_CHUNK,
  PROVIDER_REQUIRED_MESSAGE,
  providerRequiredError,
};
