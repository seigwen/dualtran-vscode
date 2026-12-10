/**
 * Feedback channel (FEEDBACK SPEC 1.0.0, rules F1–F4).
 *
 * Pure CommonJS module — no `vscode` import — so the URL builders, the
 * diagnostics block and the command projection stay unit-testable.
 *
 * Red line (asserted negatively in tests/feedback.test.js): the artifacts NEVER
 * carry an API key, a custom endpoint, editor text, the workspace path or a
 * full URL. Only the host name, the DualTran version, the VS Code version and
 * the platform reach the pre-filled form / email draft.
 */
"use strict";

const FEEDBACK_EMAIL = "seigwen@gmail.com";
const FEEDBACK_REPO = "seigwen/dualtran-vscode";
const FEEDBACK_HOST = "VS Code";
const MAX_URL_LENGTH = 1800;

function clamp(value, max) {
  const text = String(value === undefined || value === null ? "" : value);
  return text.length > max ? text.slice(0, max) : text;
}

/** The diagnostics block the user sees in the form / email body. */
function formatDiagnostics(info) {
  const host = info.hostVersion ? `${FEEDBACK_HOST} ${info.hostVersion}` : FEEDBACK_HOST;
  return [
    "### What happened",
    "<!-- Describe the problem here -->",
    "",
    "### Diagnostics",
    `- Host: ${clamp(host, 120)}`,
    `- DualTran: ${clamp(info.version, 40)}`,
    `- Platform: ${clamp(info.platform, 120)}`,
  ].join("\n");
}

function fitUrl(url) {
  if (url.length <= MAX_URL_LENGTH) return url;
  const marker = "%0A%0A### Diagnostics";
  const cut = url.lastIndexOf(marker);
  return cut > 0 ? url.slice(0, cut) : url.slice(0, MAX_URL_LENGTH);
}

/** Pre-filled GitHub issue form for this host's repository. */
function buildIssueUrl(info) {
  const title = `[${FEEDBACK_HOST}] Bug report`;
  const body = formatDiagnostics(info);
  return fitUrl(
    `https://github.com/${FEEDBACK_REPO}/issues/new` +
      `?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`
  );
}

/** No-GitHub-account fallback: a pre-filled email draft. */
function buildMailtoUrl(info) {
  const subject = `[DualTran for ${FEEDBACK_HOST} ${info.version}] Feedback`;
  const body = formatDiagnostics(info);
  return fitUrl(
    `mailto:${FEEDBACK_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`
  );
}

/** Best-effort platform label (extension host runs in Node). */
function detectPlatform(processLike) {
  const proc = processLike || (typeof process !== "undefined" ? process : undefined);
  const platform = proc && proc.platform ? proc.platform : "";
  if (platform === "win32") return "Windows";
  if (platform === "darwin") return "macOS";
  if (platform === "linux") return "Linux";
  return platform || "unknown";
}

/**
 * QuickPick rows the `dualtran.reportProblem` command shows. Called by
 * extension.js with the live translator, and by the gate with package.nls.json.
 */
function feedbackChoices(t, info) {
  return [
    { label: t("feedbackOpenIssue"), detail: FEEDBACK_EMAIL, target: buildIssueUrl(info) },
    { label: t("feedbackSendEmail"), detail: FEEDBACK_EMAIL, target: buildMailtoUrl(info) },
  ];
}

module.exports = {
  FEEDBACK_EMAIL,
  FEEDBACK_HOST,
  FEEDBACK_REPO,
  buildIssueUrl,
  buildMailtoUrl,
  detectPlatform,
  feedbackChoices,
  formatDiagnostics,
};
