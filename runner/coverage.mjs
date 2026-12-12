// Coverage pass (PLAN W2): a second Prune call that reads the FULL README next to the draft plan
// and lists what the draft misses. The model only reports; the verdict is a fixed rule in code:
// any finding, a "not complete" answer, or a failed/malformed call => abstain (no README blame).
import { replyText } from "./extract.mjs";

export const COVERAGE_SYSTEM_V1 = `You check a draft quickstart plan against the FULL README it came from.
The plan will run on a fresh Ubuntu machine that already has: Node LTS + npm, pnpm and yarn (corepack), bun, Python 3 + pip + uv, Go, make, git. The repository is already cloned and the terminal starts in the repository root. There is NO Docker, NO database server, NO API keys or accounts, NO interactive terminal (nobody can answer prompts), and nobody can write files by hand.
Tools in that list are present: never report them as missing.
Return ONLY a JSON object:
{"omitted_prerequisites":[{"what":"...","readme_lines":"12-14 or null"}],
 "wrong_section":{"is_wrong":false,"note":"","better_lines":"40-48 or null"},
 "ordering_problems":[{"note":"..."}],
 "cannot_execute":[{"command":"...","reason":"interactive|secret|docker|database|file_creation|gui|external_service|other"}],
 "complete":true,
 "reason":"one sentence"}
Definitions:
- omitted_prerequisites: something the plan needs that is not installed on the machine above and that neither the plan nor the README provides as a command (a missing install line, a missing "go mod init", a tool the README never installs).
- wrong_section: the draft took commands from the wrong part of the README (for example a global-install or "use it in your own project" section when the README has a development/run section for this repository, or a generator that creates a NEW project elsewhere instead of running this one).
- ordering_problems: steps in the wrong order, or a step that depends on a later one.
- cannot_execute: README steps the run needs that this machine cannot do non-interactively: prompts or wizards, secrets/API keys, Docker, databases, GUIs, or creating a file from a code block.
- complete: true ONLY if running the draft exactly as written on this machine is a fair test of the README, so a failure could be blamed on the README. Otherwise false.
Output raw JSON only: no markdown fence, no prose.`;

/** What the runner has before any repo code runs (read from the execute job's baseline line). */
export const BASELINE = [
  "Ubuntu 26.04, unprivileged user (no sudo)",
  "Node.js 24 LTS with npm 11; pnpm and yarn through corepack (corepack also installs the pnpm/yarn version a project pins)",
  "bun 1.x",
  "Python 3.12 with pip; uv (uv also installs the Python version a project asks for, e.g. requires-python >= 3.13)",
  "Go 1.26",
  "make, git, curl",
];

/** Round 2 (eval/RESULTS.md): v1 plus the baseline with versions and three general rules. */
export function coverageSystemV2(baseline = BASELINE) {
  return `You check a draft quickstart plan against the FULL README it came from.
The plan will run on a fresh machine with this BASELINE (installed, with versions):
${baseline.map((b) => `- ${b}`).join("\n")}
The repository is already cloned and the terminal starts in the repository root. There is NO Docker daemon, NO database server, NO API keys or accounts, NO interactive terminal (nobody can answer prompts), and nobody can write files by hand.
Tools in the BASELINE are present: never report them as missing.
Return ONLY a JSON object:
{"omitted_prerequisites":[{"what":"...","readme_lines":"12-14 or null"}],
 "wrong_section":{"is_wrong":false,"note":"","better_lines":"40-48 or null"},
 "ordering_problems":[{"note":"..."}],
 "cannot_execute":[{"command":"...","reason":"interactive|secret|docker|database|file_creation|gui|external_service|other"}],
 "complete":true,
 "reason":"one sentence"}
Definitions:
- omitted_prerequisites: something the plan needs that is not in the BASELINE and that neither the plan nor the README provides as a command (a missing install line, a missing "go mod init", a tool the README never installs).
- wrong_section: the draft took commands from the wrong part of the README, when the README has a development/run section for this repository and the draft used another section instead.
- ordering_problems: steps in the wrong order, a step that depends on a later one, or a step that runs in the wrong directory.
- cannot_execute: README steps the run needs that this machine cannot do non-interactively: prompts or wizards, secrets/API keys, Docker, databases, GUIs, or creating a file from a code block.
- complete: true ONLY if running the draft exactly as written on this machine is a fair test of the README, so a failure could be blamed on the README. Otherwise false.
Judging rules:
1. Versions. A README requirement such as "Node.js >= 20", "Python 3.8 or later" or "Go 1.22+" is NOT an omitted prerequisite when the BASELINE version meets it, or when a BASELINE tool installs that version itself (uv for Python, corepack for pnpm/yarn). Report a version only when neither is true.
2. Packages. When the repository is a package (a library, a CLI or a generator) and the README has NO separate section for developing or running this repository, the README's install command plus the usage commands it shows ARE the quickstart: that is not a wrong section. A usage example that exists only as source code to save in a file is still cannot_execute (file_creation), and a generator that asks questions is still cannot_execute (interactive).
3. Working directory. The plan must run inside the cloned repository. If it makes a new empty directory ("mkdir X" then "cd X") or changes into a directory that no earlier plan step creates, and then installs, builds or serves there, the plan is NOT complete: report it in ordering_problems. A "cd" into a directory that an earlier plan command creates and fills (a generator's output) is fine.
Output raw JSON only: no markdown fence, no prose.`;
}

export const COVERAGE_SYSTEM_V2 = coverageSystemV2();
/** Prompt in use: v1 unless env.COVERAGE_PROMPT === "v2". v2 tied v1 on exact plans on the 8 held-out READMEs but
 *  raised false README-blame risk (0/4 -> 1/4; 1/12 -> 3/12 on the 24), the costliest error, so v1 stays (eval/RESULTS.md). */
export const COVERAGE_SYSTEM = COVERAGE_SYSTEM_V1;
export const coverageSystemFor = (v) => (v === "v1" ? COVERAGE_SYSTEM_V1 : COVERAGE_SYSTEM_V2);

/** Full README with line numbers (spans must point at real lines), plus the draft. ~60K chars max. */
export const COVERAGE_MAX_CHARS = 60000;
const numberedReadme = (readme) => String(readme ?? "").split("\n").map((l, i) => `L${i + 1}: ${l}`).join("\n");
/** P18: a README longer than the coverage window was never read in full, so "complete" proves nothing. */
export const coverageTruncated = (readme) => numberedReadme(readme).length > COVERAGE_MAX_CHARS;
export function coverageContext(repo, readme, draftSteps) {
  // "L12: " not "12| ": Prune's edge firewall reads "N| cmd" lines as shell pipes and returns its 403 "Blocked" page (P14).
  const numbered = numberedReadme(readme).slice(0, COVERAGE_MAX_CHARS);
  const draft = (Array.isArray(draftSteps) ? draftSteps : []).map((s) => ({ command: s.command, kind: s.kind ?? "command" }));
  return `Repository: ${repo}\n\nDRAFT PLAN:\n${JSON.stringify({ steps: draft })}\n\nFULL README (line-numbered):\n${numbered}`;
}

export function parseJsonLoose(text) {
  const s = String(text ?? "").indexOf("{"), e = String(text ?? "").lastIndexOf("}");
  if (s < 0 || e <= s) throw new Error("no JSON object");
  return JSON.parse(text.slice(s, e + 1));
}

const list = (x) => (Array.isArray(x) ? x : []);

/** Fixed rule: plan only when the model says complete AND reports no finding. Everything else abstains. */
export function decideCoverage(report, { truncated = false } = {}) {
  if (!report || typeof report !== "object") return { verdict: "abstain", reasons: ["coverage pass gave no report"] };
  const reasons = [];
  if (truncated) reasons.push(`README longer than the ${COVERAGE_MAX_CHARS}-character coverage window; not checked in full`);
  // P18: a bare {complete:true} with none of the finding lists is not a check we can trust.
  if (report.complete === true && !["omitted_prerequisites", "ordering_problems", "cannot_execute"].some((k) => Array.isArray(report[k])))
    reasons.push("coverage report was sparse (no finding lists), not a full check");
  for (const o of list(report.omitted_prerequisites)) reasons.push(`omitted prerequisite: ${o?.what ?? o}`);
  if (report.wrong_section?.is_wrong === true) reasons.push(`wrong section: ${report.wrong_section.note ?? ""}`.trim());
  for (const o of list(report.ordering_problems)) reasons.push(`ordering: ${o?.note ?? o}`);
  for (const c of list(report.cannot_execute)) reasons.push(`cannot execute (${c?.reason ?? "other"}): ${c?.command ?? ""}`.trim());
  if (report.complete !== true) reasons.push(`not complete: ${report.reason ?? "model did not say complete"}`);
  return { verdict: reasons.length ? "abstain" : "plan", reasons };
}

/** One coverage call through an OpenAI-compatible gateway (Prune). Injectable fetch for tests.
 *  Returns { verdict, reasons, report, meta } and never throws: a failed call abstains. */
/** Prune dashboard attribution: per-feature spend and per-run sessions (no secrets in either). */
export const pruneHeaders = (env, feature) => ({ "x-prune-feature-id": feature,
  ...(env.JOB_ID && /^[\w-]{1,64}$/.test(env.JOB_ID) ? { "x-prune-session-id": env.JOB_ID } : {}) });

/** Deterministic working-directory rule (the eleventy card 2jkyapny2v2c served an empty folder): a plan that makes a
 *  new folder and cds into it, then installs/serves there, is not a test of the cloned repository. */
export function freshDirProblem(steps) {
  const made = new Set();
  const parts = (steps ?? []).flatMap((s) => String(s?.command ?? "").split(/\s*(?:&&|;)\s*/)).map((x) => x.trim()).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const mk = /^mkdir\s+(?:-p\s+)?["']?([\w.-]+)["']?$/.exec(parts[i]);
    if (mk) { made.add(mk[1].replace(/\/$/, "")); continue; }
    const cd = /^cd\s+["']?([\w.-]+)\/?["']?$/.exec(parts[i]);
    if (cd && made.has(cd[1]) && i < parts.length - 1)
      return `working directory: the plan creates a new empty folder '${cd[1]}' and runs '${parts[i + 1].slice(0, 80)}' inside it instead of the cloned repository`;
  }
  return null;
}

export async function coveragePass(env, repo, readme, draftSteps, f = fetch) {
  const base = env.PRUNE_BASE_URL || "https://api.withprune.com/v1";
  const model = env.PRUNE_MODEL || "auto";
  const t0 = Date.now();
  const prompt_version = env.COVERAGE_PROMPT === "v2" ? "v2" : "v1";
  const meta = { prompt_version, status: null, latency_ms: null, ...pruneMeta(null), error: null };
  if (!draftSteps?.length) return { verdict: "abstain", reasons: ["empty draft"], report: null, meta: { ...meta, error: "skipped: empty draft" } };
  try {
    const r = await f(`${base}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${env.PRUNE_API_KEY}`, ...pruneHeaders(env, "coldstart-coverage") },
      body: JSON.stringify({ model, temperature: 0, max_tokens: 1500,
        messages: [{ role: "system", content: coverageSystemFor(prompt_version) }, { role: "user", content: coverageContext(repo, readme, draftSteps) }] }),
      signal: AbortSignal.timeout(Number(env.COVERAGE_TIMEOUT_MS) || 45000),
    });
    meta.status = r.status;
    if (!r.ok) throw new Error(`coverage HTTP ${r.status}`);
    const b = await r.json();
    meta.latency_ms = Date.now() - t0;
    Object.assign(meta, pruneMeta(b, r.headers));
    const report = parseJsonLoose(replyText(b));
    return { ...decideCoverage(report, { truncated: coverageTruncated(readme) }), report, meta };
  } catch (e) {
    meta.latency_ms ??= Date.now() - t0;
    meta.error = String(e.message).slice(0, 200);
    return { verdict: "abstain", reasons: [`coverage call failed: ${meta.error}`], report: null, meta };
  }
}

/** The gateway fields we record per call (no secrets: a receipt is noted as present, not copied).
 *  Prune puts them in body.prune_metadata and mirrors some in x-prune-* headers. */
export function pruneMeta(b, headers = null) {
  const m = b?.prune_metadata ?? {};
  const h = (k) => (headers && typeof headers.get === "function" ? headers.get(k) : null);
  const num = (x) => (typeof x === "number" ? x : null);
  return { cache_hit: typeof m.cache_hit === "boolean" ? m.cache_hit : h("x-prune-cache-hit") === null ? null : h("x-prune-cache-hit") === "true",
           cache_type: m.cache_type ?? h("x-prune-cache-type"),
           routed_model: m.routed_model ?? null,
           served_model: h("x-prune-served-model") ?? b?.modelVersion ?? b?.model ?? null,
           route_reason: m.route_reason ?? h("x-prune-route-reason"),
           provider: typeof m.provider === "string" ? m.provider : h("x-prune-provider"),
           receipt_present: Boolean(m.receipt_signature || h("x-prune-receipt-signature")),
           usage: b?.usage ?? b?.usageMetadata ?? null,
           cost_with_prune_usd: num(m.cost_with_prune_usd), cost_without_prune_usd: num(m.cost_without_prune_usd),
           cost_saved_usd: num(m.cost_saved_usd), tokens_saved: num(m.tokens_saved),
           pii_entities_redacted: num(m.pii_entities_redacted), json_repair_applied: m.json_repair_applied ?? null,
           shield_canary_injected: m.shield_canary_injected ?? null, gateway_total_ms: num(m.latency_ms?.total_ms) };
}
