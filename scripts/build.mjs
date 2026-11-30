/**
 * build.mjs — bundle the extension into dist/extension.js.
 *
 * The host now shares @dualtran/core with the other DualTran surfaces, and the
 * core speaks several provider dialects through the Vercel AI SDK. Both are ESM
 * with a dependency tree, so the VSIX ships one bundled CommonJS file instead of
 * a `src/` folder and a node_modules copy.
 *
 * The unit tests still load the unbundled `extension.js`; this bundle is what
 * the marketplace and the user's VS Code run.
 */
import esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const noMinify = process.argv.includes("--no-minify");

fs.mkdirSync(path.join(ROOT, "dist"), { recursive: true });

const result = await esbuild.build({
  absWorkingDir: ROOT,
  entryPoints: ["extension.js"],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node18",
  external: ["vscode"],
  outfile: "dist/extension.js",
  sourcemap: false,
  minify: !noMinify,
  legalComments: "none",
  banner: {
    js: `/* DualTran for VS Code ${pkg.version} — bundles @dualtran/core (MPL-2.0, https://github.com/seigwen/DualTran-extension) and the Vercel AI SDK. */`,
  },
  logLevel: "warning",
  metafile: true,
});

const size = fs.statSync(path.join(ROOT, "dist", "extension.js")).size;
const inputs = Object.keys(result.metafile.inputs).length;
console.log(`[build] dist/extension.js — ${(size / 1024 / 1024).toFixed(2)} MB from ${inputs} inputs`);
