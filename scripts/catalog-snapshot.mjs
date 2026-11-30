#!/usr/bin/env node
/**
 * catalog-snapshot.mjs — freeze the models.dev catalogue into the extension.
 *
 *   node scripts/catalog-snapshot.mjs          # refresh src/catalog-snapshot.json
 *   node scripts/catalog-snapshot.mjs --check  # verify the committed snapshot (no network)
 *
 * Why: the panel must show the full provider list on a machine whose VS Code
 * proxy is broken or whose network is down. The snapshot is the offline floor;
 * the extension still refreshes from models.dev in the background (24 h TTL) and
 * only uses this file when the network path fails.
 *
 * The file carries the same projection the runtime uses (providers, modelsById,
 * reasoning) so nothing has to re-project it at startup.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TARGET = path.join(ROOT, "src", "catalog-snapshot.json");
const URL_ = process.env.MODELS_DEV_URL || "https://models.dev/api.json";
const MIN_PROVIDERS = 150;

const require_ = createRequire(import.meta.url);
const { projectCatalog } = require_(path.join(ROOT, "src", "catalog.js"));

const checkOnly = process.argv.slice(2).includes("--check");

function validate(snapshot, origin) {
  const problems = [];
  if (!snapshot || typeof snapshot !== "object") return [`${origin}: not an object`];
  if (!snapshot.fetchedAt) problems.push(`${origin}: fetchedAt is missing`);
  const providers = snapshot.providers;
  if (!Array.isArray(providers)) problems.push(`${origin}: providers is not an array`);
  else {
    if (providers.length < MIN_PROVIDERS) problems.push(`${origin}: only ${providers.length} providers (need >= ${MIN_PROVIDERS})`);
    for (const provider of providers) {
      if (!provider || !provider.id || !provider.name) problems.push(`${origin}: a provider has no id/name`);
      else if (!Array.isArray(provider.models) || provider.models.length === 0) problems.push(`${origin}: ${provider.id} has no models`);
    }
    for (const required of ["anthropic", "openai", "google", "deepseek"]) {
      if (!providers.some((provider) => provider.id === required)) problems.push(`${origin}: "${required}" is missing`);
    }
  }
  if (!snapshot.modelsById || typeof snapshot.modelsById !== "object") problems.push(`${origin}: modelsById is missing`);
  return problems;
}

if (checkOnly) {
  const raw = fs.readFileSync(TARGET, "utf8");
  const snapshot = JSON.parse(raw);
  const problems = validate(snapshot, "src/catalog-snapshot.json");
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exit(1);
  }
  console.log(
    `[catalog] snapshot ok — ${snapshot.providers.length} providers, ${(raw.length / 1024 / 1024).toFixed(2)} MB, fetched ${snapshot.fetchedAt}`
  );
  process.exit(0);
}

const res = await fetch(URL_);
if (!res.ok) {
  console.error(`[catalog] models.dev answered HTTP ${res.status}`);
  process.exit(1);
}
const raw = await res.json();
const projection = projectCatalog(raw);
const snapshot = { fetchedAt: new Date().toISOString().slice(0, 10), ...projection };
const problems = validate(snapshot, "live models.dev");
if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
fs.writeFileSync(TARGET, JSON.stringify(snapshot) + "\n", "utf8");
console.log(
  `[catalog] wrote src/catalog-snapshot.json — ${snapshot.providers.length} providers, ${(fs.statSync(TARGET).size / 1024 / 1024).toFixed(2)} MB, ${snapshot.fetchedAt}`
);
