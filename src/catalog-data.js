/**
 * catalog-data.js — where the panel's provider catalogue comes from.
 *
 * 1. a fresh cache in the extension's global storage (24 h TTL) — instant;
 * 2. a network refresh from models.dev — best effort, 12 s timeout;
 * 3. the snapshot bundled at build time (`src/catalog-snapshot.json`).
 *
 * The bundled snapshot is the floor: a broken VS Code proxy, a captive portal or
 * an offline laptop must still show the full provider list. The caller is told
 * which rung answered (`source`), so the panel can say so instead of silently
 * showing a short list.
 */
"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { MODELS_DEV_URL, projectCatalog } = require("./catalog");
const SNAPSHOT = require("./catalog-snapshot.json");

const CATALOG_FILE = "catalog.json";
const CATALOG_TTL = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 12000;

const hasProviders = (data) => Boolean(data && Array.isArray(data.providers) && data.providers.length > 0);
const dayOf = (value) => new Date(value).toISOString().slice(0, 10);

/** The catalogue frozen into the VSIX (see scripts/catalog-snapshot.mjs). */
function snapshotCatalogue() {
  return {
    data: { providers: SNAPSHOT.providers, modelsById: SNAPSHOT.modelsById, reasoning: SNAPSHOT.reasoning },
    source: "bundled",
    fetchedAt: SNAPSHOT.fetchedAt,
    error: "",
  };
}

function catalogPath(context) {
  return path.join(context.globalStorageUri.fsPath, CATALOG_FILE);
}

async function readCache(context) {
  try {
    return JSON.parse(await fs.readFile(catalogPath(context), "utf8"));
  } catch {
    return null;
  }
}

/**
 * @returns {{data: object, source: "network"|"cache"|"bundled", fetchedAt: string, error: string}}
 */
async function loadCatalogue(context, options = {}) {
  const cached = await readCache(context);
  if (cached && hasProviders(cached.data) && Date.now() - (cached.ts || 0) < CATALOG_TTL) {
    return { data: cached.data, source: "cache", fetchedAt: dayOf(cached.ts), error: "" };
  }
  let failure = "";
  try {
    const doFetch = options.fetch || fetch;
    // DT_CATALOGUE_URL lets the e2e suite point the refresh at its mock server.
    const url = options.url || process.env.DT_CATALOGUE_URL || MODELS_DEV_URL;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let res;
    try {
      res = await doFetch(url, { signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = projectCatalog(await res.json());
    if (!hasProviders(data)) throw new Error("empty catalogue");
    await fs.mkdir(context.globalStorageUri.fsPath, { recursive: true });
    await fs.writeFile(catalogPath(context), JSON.stringify({ ts: Date.now(), data }), "utf8");
    return { data, source: "network", fetchedAt: dayOf(Date.now()), error: "" };
  } catch (error) {
    failure = String((error && error.message) || error);
  }
  if (cached && hasProviders(cached.data)) {
    return { data: cached.data, source: "cache", fetchedAt: dayOf(cached.ts || Date.now()), error: failure };
  }
  return { ...snapshotCatalogue(), error: failure };
}

module.exports = { CATALOG_TTL, FETCH_TIMEOUT_MS, catalogPath, loadCatalogue, snapshotCatalogue };
