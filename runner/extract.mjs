// Job 1 (trusted): resolve the exact SHA, read the README at that SHA, turn the
// quickstart into at most 6 validated steps. Never clones or runs target code.
// Provider chain (PLAN 1.8): PRUNE -> Featherless -> Claude -> rule-based -> no_quickstart.
import { writeFileSync, appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prerequisitesText, createHints, readmeEvidence } from "./blame.mjs";
import { JOB_ID, LICENSE_RE, log, parseWindow, planCache, progress, stripPrompt, validateSteps, windowBadge } from "./lib.mjs";
import { createHash } from "node:crypto";
import { coveragePass, freshDirProblem, pruneHeaders } from "./coverage.mjs";
import { fileMeta, materializeStep } from "./materialize.mjs";
import { repoFacts } from "./brief.mjs";
import { ENV_EXAMPLES, detectServices, secretsNeeded, serviceEnv, serviceNote } from "./services.mjs";
import { applyCloneTarget, applyLibrarySetup, readmeInstall, readmeProbe } from "./library.mjs";
import { COMMAND_LINE, foldCd, hasCommandLines, uniqueFileCd } from "./cdfold.mjs";
import { detectStandard, inferredNote } from "./infer.mjs";
import { batToShell, implicitInstall, inlineProseCommands, missingServerStep, nodePin, pythonPin, readmeServerLine, requiresPythonOf } from "./adapt.mjs";

const out = process.argv[2] || "plan.json";
const REPO_URL = process.env.REPO_URL || "";
const GH = "https://api.github.com";

const ghHeaders = (accept = "application/vnd.github+json") => ({
  accept, "user-agent": "coldstart-runner", "x-github-api-version": "2022-11-28",
  ...(process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}),
});

const SYSTEM = `You turn a README's quickstart into shell steps for a fresh developer machine: Ubuntu with Node LTS + npm, pnpm and yarn (corepack), bun, Python 3 + pip + uv, Go, make, git. The repository is already cloned and the terminal starts in the repository root.
Return ONLY a JSON object: {"prerequisites":["tools the README says you must have first"],"steps":[{"title":"...","command":"...","cwd":".","timeout_seconds":120,"kind":"command|server","ready_url":"http://127.0.0.1:PORT/"}]}
A step that saves a README code block as a file is {"title":"...","kind":"materialize","path":"app.py"} (no command, no content).
Rules:
- Copy commands VERBATIM from the README, in README order. NEVER add or change a command (no extra flags, no --dir), even if the project obviously needs it (if the README skips an install step, do NOT add one: we are testing the README as written).
- The steps run one after another in ONE terminal session: a "cd" carries over to the next step. Keep the README's own "mkdir X" and "cd X" lines as their own steps and leave cwd "." (only skip "git clone" and the "cd <repo>" right after it).
- Skip steps needing accounts, API keys, Docker, databases or GUIs.
- At most 6 steps.
- A command that keeps running (a dev server, "npm run dev", "npm start", "python -m http.server", "flask run"...) is kind "server", must be the LAST step, and needs ready_url: the loopback URL where it serves (use the port the README or tool implies, e.g. Vite 5173, Next/CRA 3000).
- A library or CLI README counts too: its install line ("pip install flask", "go get ...", "npm install x", "go install ...@latest") and a first command it shows to try are the quickstart steps.
- When the README tells the reader to save a code block as a named file and then run it ("save this as app.py", "Save the code above as main.go", "create hello.py:"), put a materialize step with that exact file name right before the command that uses it. Never write the file content yourself: ColdStart copies it from the README. At most 3 materialize steps, and only for file names the README itself gives.
- Return {"steps":[]} ONLY if the README contains no shell command at all for installing, building or running.
- Output raw JSON only: no markdown fence, no prose before or after.`;

function firstJsonObject(text) {
  const s = text.indexOf("{");
  if (s < 0) throw new Error("no JSON object");
  let depth = 0, inStr = false, esc = false;
  for (let i = s; i < text.length; i++) {
    const c = text[i];
    if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return JSON.parse(text.slice(s, i + 1));
  }
  throw new Error("unterminated JSON");
}

/** Keep install/quickstart sections; about 6K tokens max. */
export function truncateReadme(md) {
  const lines = md.split("\n");
  const keep = [];
  let on = false, level = 0;
  const RELEVANT = /(install|quick ?start|getting started|setup|set up|usage|development|develop|run|running|build|local)/i;
  for (const line of lines) {
    const h = /^(#{1,6})\s+(.*)/.exec(line);
    if (h) {
      if (RELEVANT.test(h[2])) { on = true; level = h[1].length; }
      else if (on && h[1].length <= level) on = false;
    }
    if (on) keep.push(line);
  }
  const text = keep.length > 3 ? keep.join("\n") : md;
  return text.slice(0, 24000);
}

/** Reply text from an OpenAI-style body, or from a Gemini-native body (Prune passes Gemini
 *  models through as {candidates:[{content:{parts:[{text}]}}]} even on /chat/completions). */
export function replyText(b) {
  const c = b?.choices?.[0]?.message?.content;
  if (typeof c === "string" && c) return c;
  if (Array.isArray(c)) return c.map((x) => (typeof x === "string" ? x : x?.text ?? "")).join("");
  const parts = b?.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts)) return parts.filter((x) => !x?.thought).map((x) => x?.text ?? "").join("");
  return "";
}

// Provider calls take an injectable fetch so the chain order is unit-tested without network.
// A timeout is retried once (Prune latency spikes: 25s cut off two live runs); 403/429/5xx fall through at once.
export const PRUNE_TIMEOUT_MS = 40000;
const isTimeout = (e) => e?.name === "TimeoutError" || /aborted due to timeout|timed out/i.test(String(e?.message));
export async function retryOnTimeout(fn) {
  try { return await fn(); } catch (e) { if (!isTimeout(e)) throw e; return await fn(); }
}
/** Card text when Prune Shield refuses the README (the README is untrusted input). Same string in src/validate.ts. */
export const SHIELD_REASON = "README text was blocked by Prune Shield (prompt injection)";

async function openAiCompat(f, name, base, key, model, context, ms, extraHeaders = {}) {
  const t0 = Date.now();
  const r = await f(`${base}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}`, ...extraHeaders },
    body: JSON.stringify({ model, temperature: 0, max_tokens: 1500,
      messages: [{ role: "system", content: SYSTEM }, { role: "user", content: context }] }),
    signal: AbortSignal.timeout(ms),
  });
  if (name === "prune" && r.status === 403) {
    const t = await r.text().catch(() => "");
    // Shield's injection rail answers JSON with code prompt_injection; stop, never hand that README to another model.
    if (/prompt_injection/i.test(t)) throw Object.assign(new Error("Prune Shield blocked the README (HTTP 403 prompt_injection)"), { shield: "prompt_injection" });
    throw new Error(`${name} HTTP 403${/<title>\s*Blocked/i.test(t) ? " (gateway firewall page)" : ""}`);
  }
  if (!r.ok) throw new Error(`${name} HTTP ${r.status}`);
  const b = await r.json();
  const text = replyText(b);
  const meta = b.prune_metadata ?? {};
  return { json: firstJsonObject(text), model: b.model || b.modelVersion || meta.receipt_model || model,
           receipt_signature: meta.receipt_signature ?? null, routed_model: meta.routed_model ?? null,
           cache_hit: typeof meta.cache_hit === "boolean" ? meta.cache_hit : null,
           gateway_provider: typeof meta.provider === "string" ? meta.provider : null, latency_ms: Date.now() - t0,
           cost_usd: typeof meta.cost_with_prune_usd === "number" ? meta.cost_with_prune_usd : null,
           cost_without_prune_usd: typeof meta.cost_without_prune_usd === "number" ? meta.cost_without_prune_usd : null };
}

async function claude(f, env, context) {
  const model = env.CLAUDE_MODEL || "claude-haiku-4-5";
  const r = await f("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": env.ANTHROPIC_API_KEY,
               "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model, max_tokens: 1500, temperature: 0, system: SYSTEM,
      messages: [{ role: "user", content: context }] }),
    signal: AbortSignal.timeout(60000),
  });
  if (!r.ok) throw new Error(`claude HTTP ${r.status}`);
  const b = await r.json();
  const text = (b.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("");
  return { json: firstJsonObject(text), model: b.model || model };
}

/** Ordered provider chain: Prune (if PRUNE_API_KEY) -> Featherless (key + model) -> Claude. */
export function buildChain(env, context, f = fetch) {
  const chain = [];
  if (env.PRUNE_API_KEY) chain.push(["prune", () => retryOnTimeout(() => openAiCompat(f, "prune", env.PRUNE_BASE_URL || "https://api.withprune.com/v1", env.PRUNE_API_KEY, env.PRUNE_MODEL || "auto", context, PRUNE_TIMEOUT_MS, pruneHeaders(env, "coldstart-extract")))]);
  if (env.FEATHERLESS_API_KEY && env.FEATHERLESS_MODEL) chain.push(["featherless", () => openAiCompat(f, "featherless", "https://api.featherless.ai/v1", env.FEATHERLESS_API_KEY, env.FEATHERLESS_MODEL, context, 45000)]);
  if (env.ANTHROPIC_API_KEY) chain.push(["claude", () => claude(f, env, context)]);
  return chain;
}

/** Try each provider once; the first answer with a steps array wins. Never names a provider that did not answer. */
export async function runChain(chain, log = () => {}) {
  const attempts = [];
  let empty = null; // first provider that answered "no steps": used only if nobody finds any
  for (const [name, fn] of chain) {
    try {
      const r = await fn();
      if (!Array.isArray(r.json?.steps)) throw new Error(`${name} returned no steps JSON`);
      if (!r.json.steps.length) {
        // A small model may miss a quickstart; ask the next provider before concluding there is none.
        attempts.push({ provider: name, outcome: "no steps" });
        empty ??= { name, r };
        continue;
      }
      attempts.push({ provider: name, outcome: "ok" });
      return { name, r, attempts };
    } catch (e) {
      attempts.push({ provider: name, outcome: String(e.message).slice(0, 200) });
      log(`provider ${name} failed: ${e.message}`);
      if (e.shield) return { name: null, r: null, attempts, shield: e.shield }; // no fall-through on a Shield block
    }
  }
  return empty ? { ...empty, attempts } : { name: null, r: null, attempts };
}

/** P17 fix 1: steps that install but never run anything: some install step, no server, no run-like command. */
const INSTALL_RE = /\b(?:npm|pnpm|yarn|bun)\s+(?:install|i|ci|add)\b|^\s*(?:yarn|pnpm|bun)\s*$|\bpip3?\s+install\b|\bpoetry\s+install\b|\buv\s+(?:sync|pip\s+install)\b|\bpipenv\s+install\b|\bgo\s+mod\s+(?:download|tidy)\b/m;
const RUNLIKE_RE = /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:start|dev|serve)\b|\bpython3?\s+\S+\.py\b|\bmanage\.py\s+runserver\b|\b(?:streamlit|uvicorn|flask|gunicorn|node|nodemon|deno|go\s+run|cargo\s+run|docker(?:-compose|\s+compose)?)\b/;
export function installOnly(steps, isServer) {
  const cmds = steps.map((s) => String(s.command ?? ""));
  if (steps.some((s) => s.kind === "server") || cmds.some((c) => isServer(c) || RUNLIKE_RE.test(c))) return false;
  return cmds.some((c) => INSTALL_RE.test(c));
}
const SERVER_RE = /\b(npm|pnpm|yarn|bun)\s+(run\s+)?(dev|start|serve|preview)\b|^\s*(npx\s+)?(vite|next\s+dev|serve)\b|http\.server|flask\s+run|uvicorn\b|manage\.py\s+runserver|streamlit\s+run|gunicorn\b/;

export function guessPort(readme, cmd) {
  const flag = /(?:--port[ =]|-p\s+)(\d{2,5})/.exec(cmd);
  if (flag) return flag[1];
  if (/http\.server/.test(cmd)) return /http\.server\s+(\d{2,5})/.exec(cmd)?.[1] || "8000";
  if (/flask/.test(cmd)) return "5000";
  if (/uvicorn|runserver/.test(cmd)) return "8000";
  if (/streamlit/.test(cmd)) return "8501";
  const m = /(?:localhost|127\.0\.0\.1):(\d{2,5})/.exec(readme);
  if (m) return m[1];
  if (/vite/i.test(readme) || /vite/.test(cmd)) return "5173";
  return "3000";
}

/** Rule-based extractor: fenced shell blocks under quickstart-like headings. */
export function ruleBased(md, repoName) {
  const steps = [];
  let heading = "", inFence = false, fenceLang = "", relevant = false;
  const RELEVANT = /(install|quick ?start|getting started|setup|set up|usage|development|run|build)/i;
  for (const line of md.split("\n")) {
    const f = /^\s*(```|~~~)\s*([\w-]*)/.exec(line);
    if (f) {
      if (!inFence) { inFence = true; fenceLang = f[2].toLowerCase(); relevant = RELEVANT.test(heading); }
      else inFence = false;
      continue;
    }
    let cmd;
    if (!inFence) {
      const h = /^#{1,6}\s+(.*)/.exec(line);
      if (h) { heading = h[1]; continue; }
      // P10: commands written as plain (often indented list) lines, not in a code block.
      const c = RELEVANT.test(heading) ? COMMAND_LINE.exec(line.trim()) : null;
      if (!c) continue;
      cmd = c[1].trim();
    } else {
      if (!relevant || !["", "sh", "bash", "shell", "console", "zsh", "shell-session", "powershell", "pwsh", "ps1", "ps", "cmd", "bat", "batch"].includes(fenceLang)) continue;
      cmd = stripPrompt(line.trim());
    }
    if (!cmd || cmd.startsWith("#")) continue;
    if (/^git\s+clone\b/.test(cmd)) continue;
    if (new RegExp(`^cd\\s+${repoName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/?$`, "i").test(cmd)) continue;
    steps.push({ title: cmd, command: cmd, cwd: ".", timeout_seconds: 120, kind: "command" });
    if (steps.filter((x) => !/^cd\s/.test(x.command)).length >= 6) break; // cd lines become working folders (foldCd)
  }
  return steps;
}

/** A long-running command must be a server step, else it would just time out. */
function markServers(steps, readme) {
  return steps.map((s) => {
    if (s.kind === "materialize") return s;
    if (s.kind !== "server" && SERVER_RE.test(s.command))
      return { ...s, kind: "server", ready_url: `http://127.0.0.1:${guessPort(readme, s.command)}/` };
    if (s.kind === "server" && !s.ready_url) return { ...s, ready_url: `http://127.0.0.1:${guessPort(readme, s.command)}/` };
    return s;
  });
}

let CONTEXT = "";

/** P10: what the plan cache keeps: the provider's raw answer (post-processing re-runs, it is fixed rules) + coverage. */
export function cacheEntry(won, coverage, coverageStepsHash, savedAt) {
  const r = won.r ?? {};
  const keep = ["model", "receipt_signature", "routed_model", "cache_hit", "gateway_provider", "latency_ms", "cost_usd", "cost_without_prune_usd"];
  return { v: 1, saved_at: savedAt, name: won.name,
    r: { json: { steps: r.json?.steps ?? [], prerequisites: r.json?.prerequisites ?? [] }, ...Object.fromEntries(keep.filter((k) => r[k] !== undefined).map((k) => [k, r[k]])) },
    coverage: coverage ?? null, coverage_steps_hash: coverageStepsHash };
}

/** A cache entry is reused only when it is well-formed and holds steps; anything else re-asks the providers. */
export function reusablePlan(e) {
  if (!e || e.v !== 1 || typeof e.name !== "string" || !e.name || !/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(String(e.saved_at))) return null;
  if (!Array.isArray(e.r?.json?.steps) || !e.r.json.steps.length) return null;
  return e;
}

export const PLAN_RULES = "p19"; // bump when a plan post-processing rule changes what a cached plan means
export const stepsHash = (steps) => createHash("sha256").update(JSON.stringify((steps ?? []).map((s) => [s.kind, s.command, s.cwd]))).digest("hex");

/** Every folder of the repo at this commit (git tree API), or null when unknown (then cd folding is skipped). */
async function repoDirs(owner, name, sha) {
  try {
    const r = await fetch(`${GH}/repos/${owner}/${name}/git/trees/${sha}?recursive=1`, { headers: ghHeaders() });
    if (!r.ok) return null;
    const j = await r.json();
    if (j.truncated || !Array.isArray(j.tree)) return null;
    const dirs = new Set(j.tree.filter((t) => t.type === "tree").map((t) => t.path));
    dirs.files = new Set(j.tree.filter((t) => t.type === "blob").map((t) => t.path)); // P11: package.json checks
    dirs.sizes = new Map(j.tree.filter((t) => t.type === "blob" && Number.isInteger(t.size)).map((t) => [t.path, t.size])); // P14 judge brief
    return dirs;
  } catch { return null; }
}

/** Coverage pass after a Prune draft (eval/RESULTS.md): a second Prune call reads the full README and the fixed rule
 *  in coverage.mjs decides. "complete" keeps the plan; "incomplete" makes any failure not_verified (never README
 *  blame, see verdictOf); "skipped" when the draft did not come from Prune or the coverage call failed (today's rules). */
export async function coverageFor(env, provider, repo, readme, steps, f = fetch) {
  const skipped = (why) => ({ verdict: "skipped", prompt_version: null, reasons: [`coverage check skipped: ${why}`],
    latency_ms: null, cache_hit: null, receipt_present: false, model: null, cost_usd: null });
  if (!steps?.length) return skipped("no steps to check");
  const dir = freshDirProblem(steps); // fixed rule, no model call: always applies
  if (provider !== "prune" || !env.PRUNE_API_KEY) {
    const s = skipped("Prune was unavailable, so the plan was not checked against the full README");
    return dir ? { ...s, verdict: "incomplete", reasons: [dir, ...s.reasons] } : s;
  }
  const c = await coveragePass(env, repo, readme, steps, f);
  const m = c.meta ?? {};
  if (m.error) {
    const s = { ...skipped(`the coverage call failed (${String(m.error).slice(0, 120)})`), latency_ms: m.latency_ms ?? null };
    return dir ? { ...s, verdict: "incomplete", reasons: [dir, ...s.reasons] } : s;
  }
  const reasons = [...(dir ? [dir] : []), ...c.reasons];
  return { verdict: c.verdict === "plan" && !dir ? "complete" : "incomplete", prompt_version: m.prompt_version ?? null,
    reasons: reasons.slice(0, 6).map((r) => String(r).slice(0, 240)), latency_ms: m.latency_ms ?? null,
    cache_hit: typeof m.cache_hit === "boolean" ? m.cache_hit : null, receipt_present: m.receipt_present === true,
    model: m.served_model ?? env.PRUNE_MODEL ?? null, cost_usd: typeof m.cost_with_prune_usd === "number" ? m.cost_with_prune_usd : null };
}

/** Hackathon checks without running any target code: a blobless, no-checkout clone gives the
 *  commit history and the root file list. Git hooks are never cloned, so nothing executes. */
export function hackathonChecks(owner, name, sha, window) {
  const dir = mkdtempSync(join(tmpdir(), "cs-hist-"));
  const git = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8", timeout: 90000, maxBuffer: 64 * 1024 * 1024,
    env: { PATH: process.env.PATH, HOME: dir, GIT_TERMINAL_PROMPT: "0" } });
  try {
    git("init", "-q");
    git("fetch", "-q", "--filter=blob:none", "--no-tags", `https://github.com/${owner}/${name}.git`, sha);
    const dates = git("log", "--format=%cI", sha).split("\n").filter(Boolean);
    const files = git("ls-tree", "--name-only", sha).split("\n").filter(Boolean);
    const lic = files.find((f) => LICENSE_RE.test(f)) ?? null;
    return { window, commits: windowBadge(dates, window), license: { found: !!lic, file: lic } };
  } catch (e) {
    log("hackathon checks failed:", String(e.message).slice(0, 300));
    return { window, commits: null, license: null, error: "history unavailable" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const norm = (x) => x.replace(/\s+/g, " ").trim();
/** Evidence rule: a model may only pick commands that literally appear in the README; no hidden repairs. */
export function onlyFromReadme(steps, readme, rejected, readmeBuf = Buffer.from(String(readme), "utf8")) {
  const hay = norm(readme);
  return (Array.isArray(steps) ? steps : []).flatMap((s) => {
    // A file step keeps README bytes only: materializeStep copies the fence the README ties to this name.
    if (s?.kind === "materialize") {
      const m = materializeStep(s, readmeBuf);
      if (m.error) rejected.push(m.error);
      return m.error ? [] : [m.step];
    }
    return [s];
  }).filter((s) => {
    if (s?.kind === "materialize") return true;
    const ok = typeof s?.command === "string" && hay.includes(norm(s.command));
    if (!ok) rejected.push(`not in README, dropped: ${String(s?.command).slice(0, 200)}`);
    return ok;
  });
}

/** P19: "README has run steps" is only false when there is no README; extraction finding nothing proves nothing (grey). */
export function quickstartCheck(steps, readmeFound) {
  return steps.length > 0 ? true : readmeFound ? null : false;
}

async function main() {
  const plan = { job_id: JOB_ID, repo_url: REPO_URL, owner: null, name: null, sha: null, commit_date: null,
    readme_url: null, checks: null, extraction: { provider: null, model: null, attempts: [] }, steps: [], rejected: [], error: null };
  const m = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/.exec(REPO_URL);
  try {
    if (!m) throw new Error("bad repo_url");
    [plan.owner, plan.name] = [m[1], m[2]];
    const repo = await (await fetch(`${GH}/repos/${m[1]}/${m[2]}`, { headers: ghHeaders() })).json();
    if (!repo.default_branch || repo.private) throw new Error("repository not found or not public");
    const c = await fetch(`${GH}/repos/${m[1]}/${m[2]}/commits/${encodeURIComponent(repo.default_branch)}`, { headers: ghHeaders() });
    if (!c.ok) throw new Error(`cannot resolve HEAD (${c.status})`);
    const cj = await c.json();
    plan.sha = cj.sha;
    plan.commit_date = cj.commit?.committer?.date ?? null;
    plan.checks = hackathonChecks(m[1], m[2], plan.sha, parseWindow(process.env.WINDOW));
    const rr = await fetch(`${GH}/repos/${m[1]}/${m[2]}/readme?ref=${plan.sha}`, { headers: ghHeaders("application/vnd.github.raw+json") });
    if (rr.status === 404) { plan.checks.quickstart = false; throw new Error("no README found at this commit"); }
    if (!rr.ok) throw new Error(`README fetch ${rr.status}`);
    const readmeBuf = Buffer.from(await rr.arrayBuffer()); // raw bytes: materialize steps copy from these
    const readme = readmeBuf.toString("utf8");
    plan.readme_url = `https://github.com/${m[1]}/${m[2]}/blob/${plan.sha}/README.md`;
    plan.prereqs = prerequisitesText(readme); // rule-based; used for failure blame
    CONTEXT = `Repository: ${m[1]}/${m[2]}\n\nREADME (install/quickstart sections):\n\n${truncateReadme(readme)}`;

    // P10 stable plan: the same repo + SHA + README bytes reuse the plan saved by the first run.
    // P11: the rules version is part of the key, so plans saved under older cd rules are read again once.
    const readmeDigest = createHash("sha256").update(`rules=${PLAN_RULES}\n`).update(readmeBuf).digest("hex");
    const saved = reusablePlan(await planCache("get", plan.sha, readmeDigest));
    const won = saved
      ? { name: saved.name, r: saved.r, attempts: [{ provider: "plan-cache", outcome: `reused plan saved ${saved.saved_at}` }] }
      : await runChain(buildChain(process.env, CONTEXT), log);
    if (saved) plan.extraction.plan_reused_at = saved.saved_at;
    plan.extraction.attempts.push(...won.attempts);
    if (won.name) {
      const r = won.r;
      const v = validateSteps(markServers(onlyFromReadme(r.json.steps, readme, plan.rejected, readmeBuf), readme));
      plan.extraction = { ...plan.extraction, provider: won.name, model: r.model,
        ...(r.receipt_signature ? { receipt_signature: r.receipt_signature } : {}),
        ...(r.routed_model ? { routed_model: r.routed_model } : {}),
        ...(won.name === "prune" ? { cache_hit: r.cache_hit, gateway_provider: r.gateway_provider, latency_ms: r.latency_ms,
          cost_usd: r.cost_usd ?? null, cost_without_prune_usd: r.cost_without_prune_usd ?? null } : {}) };
      plan.steps = v.steps; plan.rejected.push(...v.rejected);
      const pre = Array.isArray(r.json.prerequisites) ? r.json.prerequisites.filter((x) => typeof x === "string").slice(0, 8) : [];
      if (pre.length) plan.prereq_hint = `Extractor read these README prerequisites: ${pre.join(", ").slice(0, 240)}`;
    }
    if (won.shield) plan.shield_block = { code: won.shield, reason: SHIELD_REASON };
    // P10 guard: a README with commands in it is never "no quickstart" because a model returned none.
    if (!won.shield && (!plan.extraction.provider || (!plan.steps.length && hasCommandLines(readme)))) {
      const v = validateSteps(markServers(ruleBased(readme, m[2]), readme));
      if (plan.extraction.provider) plan.extraction.attempts.push({ provider: plan.extraction.provider, outcome: "no steps, README has commands: rule-based fallback" });
      plan.extraction.provider = "rule-based extractor";
      plan.extraction.model = null;
      plan.extraction.attempts.push({ provider: "rule-based", outcome: v.steps.length ? "ok" : "no fenced commands" });
      plan.steps = v.steps; plan.rejected = v.rejected;
    }
    // P10: README `cd <dir>` lines (and "in the X folder") become the working folder of the steps after them.
    const dirs = await repoDirs(m[1], m[2], plan.sha);
    if (dirs) { const fc = foldCd(plan.steps, readme, m[2], dirs); plan.steps = validateSteps(fc.steps).steps; plan.cd_notes = fc.notes; plan.absent_cd = fc.absent;
      const uf = uniqueFileCd(plan.steps, dirs.files); plan.steps = uf.steps; plan.cd_notes = [...uf.notes, ...plan.cd_notes]; }
    // P6 runner rules (runner/library.mjs): README clone-target folder, library example in a fresh project.
    const ct = applyCloneTarget(plan.steps, readme, m[1], m[2]);
    const manifests = {};
    for (const [k, f] of [["gomod", "go.mod"], ["pyproject", "pyproject.toml"]]) {
      const mr = await fetch(`${GH}/repos/${m[1]}/${m[2]}/contents/${f}?ref=${plan.sha}`, { headers: ghHeaders("application/vnd.github.raw+json") });
      if (mr.ok) manifests[k] = (await mr.text()).slice(0, 20000);
    }
    // P9: a database the README or .env example names runs as a throwaway service container in the execute job.
    let envText = "";
    for (const f of ENV_EXAMPLES) {
      const er = await fetch(`${GH}/repos/${m[1]}/${m[2]}/contents/${f}?ref=${plan.sha}`, { headers: ghHeaders("application/vnd.github.raw+json") });
      if (er.ok) envText += `${(await er.text()).slice(0, 20000)}\n`;
    }
    plan.services = detectServices(readme, envText);
    plan.service_env = serviceEnv(plan.services, envText);
    plan.secrets_needed = secretsNeeded(envText, plan.service_env, readme);
    const lib = applyLibrarySetup(ct.steps, manifests);
    const pr = readmeProbe(lib.steps, readme);
    const ri = readmeInstall(pr.steps, readme);
    plan.steps = ri.steps;
    // P13 (runner/adapt.mjs): fixed adaptations to the runner; each one is said on the card.
    const raw = async (path) => {
      const fr = await fetch(`${GH}/repos/${m[1]}/${m[2]}/contents/${path}?ref=${plan.sha}`, { headers: ghHeaders("application/vnd.github.raw+json") });
      return fr.ok ? (await fr.text()).slice(0, 50000) : null;
    };
    const adaptNotes = [];
    const ms = plan.shield_block ? null : missingServerStep(plan.steps, readme, (c) => SERVER_RE.test(c), plan.secrets_needed, (c) => guessPort(readme, c));
    if (ms) {
      const v = validateSteps([ms.step]).steps;
      if (v.length) { plan.steps = [...plan.steps, v[0]]; plan.service_env = [...plan.service_env, ...ms.env]; adaptNotes.push(ms.note); }
    }
    // Commands written inline in prose ("- run `setup.bat` from the repo directory"); simple .bat files become shell.
    if (!plan.steps.length && !plan.shield_block) {
      const prose = [];
      for (const c of inlineProseCommands(readme)) {
        const bat = /^(?:\.\/)?([\w.-]+\.(?:bat|cmd))$/i.exec(c);
        if (bat) {
          const lines = dirs?.files && !dirs.files.has(bat[1]) ? null : batToShell(await raw(bat[1]));
          if (!lines) continue;
          for (const l of lines) prose.push(l);
          adaptNotes.push(`translated '${bat[1]}' (Windows) to shell lines`);
        } else prose.push(c);
      }
      const v = validateSteps(prose.map((c) => SERVER_RE.test(c)
        ? { title: c, command: c, cwd: ".", kind: "server", ready_url: `http://127.0.0.1:${guessPort(readme, c)}/` }
        : { title: c, command: c, cwd: "." })).steps;
      if (v.length) { plan.steps = v; adaptNotes.unshift("read commands written inline in the README's text"); }
    }
    // P17 fix 1: the README installs but never starts the app: append the standard start step from the project's
    // own files. Only its server step is added and marked inferred, so a failure there never blames the README.
    if (plan.steps.length && !plan.shield_block && dirs?.files && installOnly(plan.steps, (c) => SERVER_RE.test(c))) {
      // The README's own start line (a heading, a commented line the model dropped) wins over a standard guess;
      // it runs where the last install ran.
      const own = readmeServerLine(readme, (c) => SERVER_RE.test(c));
      const cwd = plan.steps.at(-1)?.cwd ?? ".";
      const std = own ? null : await detectStandard({ files: dirs.files, read: raw });
      const add = own
        ? validateSteps([{ title: "Start the app (README)", command: own, cwd, kind: "server", ready_url: `http://127.0.0.1:${guessPort(readme, own)}/`, timeout_seconds: 300, capture_screenshot: true }]).steps
        : validateSteps((std?.steps ?? []).filter((s) => s.kind === "server")).steps.map((s) => ({ ...s, inferred: true }));
      if (add.length) {
        plan.steps = [...plan.steps, ...add];
        adaptNotes.push(own ? `the plan dropped the README's start line '${own}'; put it back`
          : `README installs but never starts the app; added the standard start '${add[0].command}' from ${std.from}`);
        log(`appended start: ${add[0].command}`);
      }
    }
    // P14 fix 1: last of the step insertions, so the install lands right before the run line, after every cd,
    // clone-in-place or added server step, in the folder the shell is really in there.
    const ii = implicitInstall(plan.steps, dirs?.files);
    plan.steps = ii.steps; adaptNotes.push(...ii.notes);
    const pin = pythonPin({ pythonVersion: dirs?.files?.has(".python-version") ? await raw(".python-version") : null,
      runtime: dirs?.files?.has("runtime.txt") ? await raw("runtime.txt") : null, readme,
      requiresPython: dirs?.files?.has("pyproject.toml") ? requiresPythonOf(await raw("pyproject.toml")) : null });
    if (pin) plan.python_pin = pin;
    if (dirs?.files?.has("package.json") || dirs?.files?.has(".nvmrc") || dirs?.files?.has(".node-version")) {
      let engines = null;
      try { engines = dirs.files.has("package.json") ? JSON.parse(await raw("package.json") ?? "{}")?.engines?.node ?? null : null; } catch { /* not JSON */ }
      const np = nodePin({ nvmrc: dirs.files.has(".nvmrc") ? await raw(".nvmrc") : null,
        nodeVersion: dirs.files.has(".node-version") ? await raw(".node-version") : null, engines });
      if (np) plan.node_pin = np;
    }
    // P12: the README gives no run steps: try the standard way from the project's own files (runner/infer.mjs).
    // These steps are never README steps: the card says so, and a failure never blames the README.
    if (!plan.steps.length && !plan.shield_block && dirs?.files) {
      const std = await detectStandard({ files: dirs.files, read: async (path) => {
        const fr = await fetch(`${GH}/repos/${m[1]}/${m[2]}/contents/${path}?ref=${plan.sha}`, { headers: ghHeaders("application/vnd.github.raw+json") });
        return fr.ok ? (await fr.text()).slice(0, 50000) : null;
      }, readme });
      if (std) {
        const note = std.readme_page ? (std.note ?? `README names the page ${std.readme_page} to open; not served`)
          : std.note ? `README gives no run steps; ${std.note}` : inferredNote(std.from);
        plan.inferred = { from: std.from, note, ...(std.reason ? { reason: std.reason } : {}) };
        plan.steps = validateSteps(std.steps).steps.map((s) => ({ ...s, inferred: true }));
        log(`inferred plan from ${std.from}: ${plan.steps.length} steps${std.reason ? ` (${std.reason})` : ""}`);
      }
    }
    plan.rejected.push(...ct.notes); // shown with the other skipped README commands
    plan.runner_notes = [serviceNote(plan.services, readme), ...(plan.cd_notes ?? []), ...ct.notes, ...lib.notes, ...pr.notes, ...ri.notes].filter(Boolean);
    plan.runner_notes = [...adaptNotes, ...plan.runner_notes].slice(0, 6);
    const covHash = stepsHash(plan.steps);
    plan.coverage = plan.inferred ? { verdict: "abstain", reasons: ["no README steps: the plan comes from the project's standard files"] }
      : saved?.coverage && saved.coverage_steps_hash === covHash ? saved.coverage
      : await coverageFor(process.env, plan.extraction.provider, `${m[1]}/${m[2]}`, readme, plan.steps.filter((s) => !s.setup));
    if (!saved && won.name && !won.shield && won.r?.json?.steps?.length)
      await planCache("put", plan.sha, readmeDigest, cacheEntry(won, plan.coverage, covHash, new Date().toISOString()));
    log(`coverage: ${plan.coverage.verdict} ${plan.coverage.reasons.join(" | ").slice(0, 300)}`);
    plan.checks.quickstart = quickstartCheck(plan.steps, true);
    const cmds = plan.steps.map((s) => (s.kind === "materialize" || s.setup ? "" : s.command)); // index-aligned with steps
    plan.create_hints = createHints(readme, cmds); // used for failure blame
    // README blame needs evidence: scan the FULL README here (trusted job, no code runs) for install
    // lines, "save this as" hints and where each step's command appears; publish quotes these lines.
    plan.evidence = readmeEvidence(readme, cmds);
    // P14 judge brief (runner/brief.mjs): needs, code facts and run steps, each quoted from a repo file. Never fatal.
    try {
      plan.brief_facts = dirs?.files ? await repoFacts({ files: dirs.files, sizes: dirs.sizes, read: raw, readme, sha: plan.sha,
        readmePath: String(plan.readme_url ?? "").split("/").pop() || "README.md" }) : null;
    } catch (e) { plan.brief_facts = null; log(`brief facts skipped: ${String(e.message).slice(0, 200)}`); }
  } catch (e) {
    plan.error = String(e.message);
    log("extract error:", plan.error);
  }
  writeFileSync(out, JSON.stringify(plan, null, 2));
  log(`steps: ${plan.steps.length} via ${plan.extraction.provider} ${plan.extraction.model ?? ""}`);
  for (const s of plan.steps) log(`  [${s.kind}] ${s.command}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `step_count=${plan.steps.length}\nservices=${(plan.services ?? []).join(",")}\n`);
  if (plan.sha) {
    await progress(1, { event: "running", source_sha: plan.sha, commit_date: plan.commit_date, checks: plan.checks,
      extraction: { provider: plan.extraction.provider, model: plan.extraction.model,
        receipt_signature: plan.extraction.receipt_signature ?? null, routed_model: plan.extraction.routed_model ?? null,
        cache_hit: plan.extraction.cache_hit ?? null, gateway_provider: plan.extraction.gateway_provider ?? null,
        latency_ms: plan.extraction.latency_ms ?? null, cost_usd: plan.extraction.cost_usd ?? null,
        cost_without_prune_usd: plan.extraction.cost_without_prune_usd ?? null, plan_reused_at: plan.extraction.plan_reused_at ?? null },
      coverage: plan.coverage ?? null, inferred: plan.inferred ?? null,
      steps: plan.steps.map((s) => ({ title: s.title, command: s.command, cwd: s.cwd, kind: s.kind, ready_url: s.ready_url,
        ...(s.inferred ? { inferred: true } : {}),
        ...(fileMeta(s) ? { file: fileMeta(s) } : {}) })) }, "coldstart");
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
