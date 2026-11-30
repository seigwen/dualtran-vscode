const test = require("node:test");
const assert = require("node:assert");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const BIN = path.join(ROOT, "node_modules", ".bin", process.platform === "win32" ? "vsce.cmd" : "vsce");

/**
 * The e2e suite runs the *source tree* (extensionDevelopmentPath), so it can
 * never catch a packaging mistake: a file excluded by .vscodeignore is present
 * on disk but missing from the .vsix, and the installed extension fails to
 * activate on the user's machine. These tests ask vsce itself what would ship.
 */
function packagedFiles() {
  const out = execFileSync(BIN, ["ls"], { cwd: ROOT, encoding: "utf8" });
  return new Set(
    out
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/\\/g, "/"))
      .filter((line) => line && !line.startsWith("#") && !line.startsWith("DONE"))
  );
}

const shipped = packagedFiles();

test("the vsix ships the bundle, not the source tree", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.strictEqual(pkg.main, "./dist/extension.js", "package.json must point at the bundle");
  assert.ok(shipped.has("dist/extension.js"), "dist/extension.js missing from the .vsix");
  const stray = [...shipped].filter((file) => file.startsWith("src/") || file === "extension.js");
  assert.deepStrictEqual(stray, [], `the source tree must not ship next to the bundle: ${stray.join(", ")}`);
  const code = fs.readFileSync(path.join(ROOT, "dist", "extension.js"), "utf8");
  assert.match(code, /@dualtran\/core/, "the bundle does not carry the shared core");
  assert.ok(code.length > 500_000, `the bundle looks truncated (${code.length} bytes)`);
  // The dialected transport is what makes non-OpenAI providers callable.
  assert.match(code, /anthropic/, "the bundle carries no Anthropic dialect");
});

test("the vsix contains the localisation bundles VS Code loads", () => {
  assert.ok(shipped.has("package.nls.json"), "package.nls.json missing from the .vsix");
  for (const file of fs.readdirSync(ROOT)) {
    if (/^package\.nls\..+\.json$/.test(file)) {
      assert.ok(shipped.has(file), `${file} missing from the .vsix`);
    }
  }
  for (const file of fs.readdirSync(path.join(ROOT, "l10n"))) {
    assert.ok(shipped.has(`l10n/${file}`), `l10n/${file} missing from the .vsix`);
  }
});

test("the vsix keeps the assets package.json points at", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  for (const field of ["icon", "main", "readme", "changelog"]) {
    if (!pkg[field]) continue;
    const rel = path.posix.normalize(pkg[field].replace(/^\.\//, ""));
    assert.ok(shipped.has(rel), `${pkg[field]} is referenced by package.json but missing from the .vsix`);
  }
});
