// Shared helpers for the ColdStart runner jobs. Node built-ins only.
import { readFileSync } from "node:fs";

export const API = (process.env.COLDSTART_API || "").replace(/\/$/, "");
export const JOB_ID = process.env.JOB_ID || "";
export const RUN_ID = process.env.GITHUB_RUN_ID || process.env.RUN_ID || "";
export const RUN_ATTEMPT = process.env.GITHUB_RUN_ATTEMPT || process.env.RUN_ATTEMPT || "1";
import { checkContent, MAX_FILES } from "./materialize.mjs";
export const MAX_STEPS = 6;
export const MAX_STEP_SECONDS = 120;
export const LOG_TAIL = 16 * 1024;

export const log = (...a) => console.log("[coldstart]", ...a);

export function readJson(path, fallback = null) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return fallback; }
}

export function tail(s, n = LOG_TAIL) {
  const b = Buffer.from(s, "utf8");
  return b.length <= n ? s : b.subarray(b.length - n).toString("utf8");
}

/** GitHub Actions OIDC token (needs `id-token: write`). Audience "coldstart" = trusted extract
 *  job (may post "running"); "coldstart-exec" = execute job (step events only). */
async function oidcToken(audience) {
  const url = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const tok = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !tok) throw new Error("OIDC not available");
  const r = await fetch(`${url}&audience=${audience}`, { headers: { authorization: `Bearer ${tok}` } });
  if (!r.ok) throw new Error(`OIDC token request ${r.status}`);
  return (await r.json()).value;
}

const tokens = {};
/** Progress callback: live hints only, never final. Failures are logged, not fatal. */
export async function progress(seq, body, audience = "coldstart-exec") {
  if (!API || !JOB_ID) return;
  try {
    const c = tokens[audience];
    if (!c || Date.now() - c.at > 4 * 60 * 1000) tokens[audience] = { value: await oidcToken(audience), at: Date.now() };
    const token = tokens[audience].value;
    const r = await fetch(`${API}/api/internal/jobs/${JOB_ID}/progress`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ ...body, seq, run_id: RUN_ID, run_attempt: RUN_ATTEMPT }),
      signal: AbortSignal.timeout(15000),
    });
    log(`progress seq=${seq} event=${body.event} -> ${r.status}`);
  } catch (e) {
    log(`progress seq=${seq} failed: ${e.message}`);
  }
}

/** Saved README plan for (repo, commit, README digest), kept by the API. op "get" returns the entry or
 *  null; op "put" saves it once (first plan wins). Any failure counts as "no saved plan". */
export async function planCache(op, sha, readme_sha256, entry) {
  if (!API || !JOB_ID) return null;
  try {
    const c = tokens.coldstart;
    if (!c || Date.now() - c.at > 4 * 60 * 1000) tokens.coldstart = { value: await oidcToken("coldstart"), at: Date.now() };
    const r = await fetch(`${API}/api/internal/jobs/${JOB_ID}/plan-cache`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${tokens.coldstart.value}` },
      body: JSON.stringify({ op, sha, readme_sha256, entry }),
      signal: AbortSignal.timeout(15000),
    });
    log(`plan-cache ${op} -> ${r.status}`);
    if (!r.ok) return null;
    const j = await r.json();
    return op === "get" ? (j.entry ?? null) : j;
  } catch (e) {
    log(`plan-cache ${op} failed: ${e.message}`);
    return null;
  }
}

/** P19 item 2: a README line copied with its shell prompt or a label ("$ ", "PS C:\\app> ", "(venv) $ ",
 *  "user@host:~/app$ ", "Terminal 1: ") -> the bare command. Lines without a prompt come back unchanged. */
const LINE_LABEL = /^(?:(?:terminal|tab|shell|window|step)\s*\d+|backend|frontend|server|client|api|web)\s*:\s+(?=\S)/i;
const LINE_PROMPT = /^(?:\(\.?[\w.-]+\)\s+)?(?:PS(?:\s+[A-Za-z]:\\[^>\n]*)?>\s+|[A-Za-z]:\\[^>\n]*>\s+|[\w.-]+@[\w.-]+:[^$\s]*\$\s+|[$%>]\s+)/;
export function stripPrompt(line) {
  const l = String(line ?? "");
  const lead = /^\s*/.exec(l)[0];
  const t = l.slice(lead.length).replace(LINE_LABEL, "").replace(LINE_PROMPT, "");
  return t ? lead + t : l;
}

/** Validate and normalise extracted steps (PLAN 1.8). Returns {steps, rejected}. */
export function validateSteps(input) {
  const out = [], rejected = [];
  const list = Array.isArray(input) ? input : [];
  for (const s of list) {
    if (out.length >= MAX_STEPS) { rejected.push("more than 6 steps"); break; }
    if (s?.kind === "materialize") {
      // Built only by runner/materialize.mjs materializeStep (bytes copied from the README); re-checked here.
      if (out.filter((x) => x.kind === "materialize").length >= MAX_FILES) { rejected.push(`more than ${MAX_FILES} files to write`); continue; }
      const c = checkContent(s);
      if (c.error) { rejected.push(`materialize ${String(s.path).slice(0, 80)}: ${c.error}`); continue; }
      const ln = Array.isArray(s.readme_lines) && s.readme_lines.every(Number.isInteger) ? s.readme_lines : null;
      const rb = Array.isArray(s.readme_bytes) && s.readme_bytes.every(Number.isInteger) ? s.readme_bytes : null;
      if (!ln || !rb) { rejected.push(`materialize ${s.path}: no README position`); continue; }
      out.push({ title: String(s.title || `Save the README's code as ${s.path}`).slice(0, 120), command: String(s.command).slice(0, 1000),
        cwd: ".", kind: "materialize", ready_url: null, timeout_seconds: 10, capture_screenshot: false,
        path: s.path, sha256: s.sha256, bytes: c.bytes.length, readme_lines: ln, readme_bytes: rb, anchor: s.anchor ?? null,
        content_b64: s.content_b64 });
      continue;
    }
    if (!s || typeof s.command !== "string" || !s.command.trim()) { rejected.push("empty command"); continue; }
    const command = s.command.split("\n").map(stripPrompt).join("\n").trim().slice(0, 1000);
    if (/^\s*git\s+clone\b/.test(command)) { rejected.push(`skipped clone: ${command}`); continue; }
    let cwd = typeof s.cwd === "string" && s.cwd.trim() ? s.cwd.trim() : ".";
    cwd = cwd.replace(/^\.\/+/, "") || ".";
    if (cwd.startsWith("/") || cwd.split("/").includes("..") || /[\0\n]/.test(cwd)) { rejected.push(`cwd escapes workspace: ${cwd}`); continue; }
    const kind = s.kind === "server" ? "server" : "command";
    let ready_url = null;
    if (kind === "server") {
      ready_url = typeof s.ready_url === "string" ? s.ready_url : "";
      if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d{2,5}(\/[^\s]*)?$/.test(ready_url)) {
        rejected.push(`server ready_url not loopback: ${ready_url}`); continue;
      }
    }
    const t = Number.isFinite(s.timeout_seconds) ? Math.round(s.timeout_seconds) : MAX_STEP_SECONDS;
    out.push({
      title: String(s.title || command).slice(0, 120),
      command, cwd, kind, ready_url,
      timeout_seconds: Math.min(Math.max(t, 10), MAX_STEP_SECONDS),
      capture_screenshot: kind === "server",
    });
    if (kind === "server") break; // a server step must be last
  }
  // A written file only counts when a README command runs after it: no trailing (or file-only) plans.
  while (out.length && out[out.length - 1].kind === "materialize") rejected.push(`materialize ${out.pop().path}: no README command runs after it`);
  return { steps: out, rejected };
}

/** HackOdisha 6.0 build window (default for the "commits in window" badge). */
export const DEFAULT_WINDOW = { start: "2026-12-11T18:30:00Z", end: "2026-12-13T06:30:00Z" };

/** "start..end" (ISO-8601 UTC) -> {start,end}; anything else -> the default window. */
export function parseWindow(s) {
  const T = "(\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d(?::\\d\\d(?:\\.\\d{1,3})?)?Z)";
  const m = new RegExp(`^${T}\\.\\.${T}$`).exec(String(s || "").trim());
  if (!m) return { ...DEFAULT_WINDOW };
  const a = Date.parse(m[1]), b = Date.parse(m[2]);
  if (!(a < b) || b - a > 31 * 86400000) return { ...DEFAULT_WINDOW };
  return { start: new Date(a).toISOString(), end: new Date(b).toISOString() };
}

/** Commits-in-window badge from commit dates (ISO strings). Pure; unit-tested. */
export function windowBadge(dates, window) {
  const a = Date.parse(window.start), b = Date.parse(window.end);
  const ts = dates.map((d) => Date.parse(d)).filter((t) => Number.isFinite(t)).sort((x, y) => x - y);
  let before = 0, inside = 0, after = 0;
  for (const t of ts) { if (t < a) before++; else if (t > b) after++; else inside++; }
  const state = !ts.length ? "no_commits" : before === 0 && after === 0 ? "all_in_window" : "outside_window";
  return {
    total: ts.length, before, inside, after, state,
    first_at: ts.length ? new Date(ts[0]).toISOString() : null,
    last_at: ts.length ? new Date(ts[ts.length - 1]).toISOString() : null,
  };
}

/** LICENSE-like file at the repository root. */
export const LICENSE_RE = /^(LICEN[CS]E|COPYING|UNLICENSE)(\.(md|txt|rst))?$/i;
