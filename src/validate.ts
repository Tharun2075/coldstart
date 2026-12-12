// Pure validation helpers shared by the Worker and the Store (unit-tested in test/).
import { scrubRunner } from "./scrub.ts";

export const TERMINAL = ["passed", "failed", "incomplete", "no_quickstart", "error"];

export const STEP_STATUSES = ["running", "passed", "failed", "timed_out", "not_run", "interrupted"];
export const MAX_LOG = 16 * 1024;

/** Allowlist a step progress event: index in range, typed fields only. Returns an error string or the fields. */
export function cleanStepEvent(ev: any, nSteps: number):
  string | { index: number; fields: { status: string; exit_code: number | null; duration_ms: number | null; log_tail: string } } {
  if (!Number.isInteger(ev?.index) || ev.index < 0 || ev.index >= nSteps) return "unknown step index";
  if (!STEP_STATUSES.includes(ev.status)) return "bad step status";
  const exit = ev.exit_code ?? null;
  if (exit !== null && !Number.isInteger(exit)) return "bad exit_code";
  const dur = ev.duration_ms ?? null;
  if (dur !== null && (!Number.isInteger(dur) || dur < 0)) return "bad duration_ms";
  const log = ev.log_tail ?? "";
  if (typeof log !== "string") return "bad log_tail";
  return { index: ev.index, fields: { status: ev.status, exit_code: exit, duration_ms: dur, log_tail: log.slice(-MAX_LOG) } };
}

export function startedCold(status: string): "yes" | "no" | "incomplete" | null {
  if (status === "passed") return "yes";
  if (status === "failed") return "no";
  if (TERMINAL.includes(status)) return "incomplete";
  return null;
}


const LOOPBACK_RE = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{2,5}\//;
export const JPEG_RE = /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/;
export const str = (v: unknown, n: number) => (typeof v === "string" ? v.slice(0, n) : null);

/** P14 judge brief from the runner: lists of {text, source}; anything else is dropped. Shown as plain text only. */
export type BriefItem = { text: string; source: string };
export type JudgeBrief = { needs: BriefItem[]; tried: BriefItem[]; code: BriefItem[]; run: BriefItem[] };
export const BRIEF_CAPS = { needs: 8, tried: 6, code: 10, run: 3 } as const;
export function sanitizeBrief(b: unknown, clean: (v: unknown, n: number) => string | null = str): JudgeBrief | null {
  if (!b || typeof b !== "object") return null;
  const list = (a: unknown, n: number): BriefItem[] => (Array.isArray(a) ? a : [])
    .filter((x: any) => x && typeof x.text === "string" && typeof x.source === "string" && x.text && x.source).slice(0, n)
    .map((x: any) => ({ text: clean(x.text, 300) ?? "", source: clean(x.source, 200) ?? "" })).filter((x) => x.text && x.source);
  const o = b as Record<string, unknown>;
  const out = { needs: list(o.needs, BRIEF_CAPS.needs), tried: list(o.tried, BRIEF_CAPS.tried), code: list(o.code, BRIEF_CAPS.code), run: list(o.run, BRIEF_CAPS.run) };
  return out.needs.length + out.tried.length + out.code.length + out.run.length ? out : null;
}
/** Outcomes that show no judge brief (the run already proved the app starts). */
export const BRIEF_HIDDEN = ["started", "started_inferred", "steps_passed", "smoke_passed", "security_selftest"];
const int = (v: unknown) => (Number.isInteger(v) ? (v as number) : null);

/** A materialize step's file record (README byte copy): path, README lines, sha256, bytes. Never the content. */
export function sanitizeFile(f: any) {
  const path = typeof f?.path === "string" && /^[\w.+-]+(\/[\w.+-]+)*$/.test(f.path) && f.path.length <= 200
    && !f.path.split("/").some((x: string) => x === ".." || (x.startsWith(".") && x !== ".env.example")) ? f.path : null;
  const lines = Array.isArray(f?.lines) && f.lines.length === 2 && f.lines.every((n: unknown) => Number.isInteger(n) && (n as number) > 0) ? [f.lines[0], f.lines[1]] : null;
  const sha256 = typeof f?.sha256 === "string" && /^[0-9a-f]{64}$/.test(f.sha256) ? f.sha256 : null;
  const bytes = Number.isInteger(f?.bytes) && f.bytes > 0 && f.bytes <= 16384 ? f.bytes : null;
  if (!path || !lines || !sha256 || !bytes) return null;
  const anchor = ["header", "before", "after"].includes(f?.anchor) ? f.anchor : null;
  return { path, lines, sha256, bytes, anchor };
}

/** 6 README steps + up to 3 labelled ColdStart setup steps (runner/library.mjs). */
export const MAX_FINAL_STEPS = 9;

/** Final steps come from the untrusted execute job via the publisher: keep allowlisted, typed fields only. */
export function sanitizeSteps(steps: any[]) {
  return steps.slice(0, MAX_FINAL_STEPS).map((s: any, i: number) => ({
    index: i,
    title: str(s?.title, 200) ?? `Step ${i + 1}`,
    command: str(s?.command, 1000) ?? "",
    cwd: str(s?.cwd, 200) ?? ".",
    ...(s?.setup === true ? { setup: true } : {}),
    ...(s?.inferred === true ? { inferred: true } : {}),
    kind: s?.kind === "server" ? "server" : s?.kind === "materialize" && sanitizeFile(s?.file) ? "materialize" : "command",
    ...(s?.kind === "materialize" && sanitizeFile(s?.file) ? { file: sanitizeFile(s.file) } : {}),
    ready_url: str(s?.ready_url, 200),
    status: STEP_STATUSES.includes(s?.status) ? s.status : "not_run",
    exit_code: int(s?.exit_code),
    duration_ms: int(s?.duration_ms),
    log_tail: (str(s?.log_tail, 1_000_000) ?? "").slice(-MAX_LOG),
    screenshot: typeof s?.screenshot === "string" && JPEG_RE.test(s.screenshot) ? s.screenshot : null,
    ran_in: typeof s?.ran_in === "string" && /^[~/][\w./@+-]*$/.test(s.ran_in) ? s.ran_in.slice(0, 200) : null,
    // Readiness proof for server steps: the HTTP code our probe got and the loopback URL that answered.
    http_status: s?.kind === "server" && Number.isInteger(s?.http_status) && s.http_status >= 100 && s.http_status < 600 ? s.http_status : null,
    ready_url_hit: s?.kind === "server" && typeof s?.ready_url_hit === "string" && LOOPBACK_RE.test(s.ready_url_hit) ? s.ready_url_hit.slice(0, 200) : null,
    // P18: the second probe a few seconds later and the compile error seen anywhere in the full (streamed) log.
    ...(s?.kind === "server" && typeof s?.still_up === "boolean" ? { still_up: s.still_up } : {}),
    ...(s?.kind === "server" && Number.isInteger(s?.recheck_status) && s.recheck_status >= 0 && s.recheck_status < 600 ? { recheck_status: s.recheck_status } : {}),
    ...(typeof s?.compile_error === "string" && s.compile_error ? { compile_error: s.compile_error.slice(0, 200) } : {}),
    ...(typeof s?.probe_note === "string" && s.probe_note ? { probe_note: s.probe_note.slice(0, 200) } : {}),
    // P18: the README attempt and our one retry, kept apart; fixed_by only on a step that passed.
    ...(Array.isArray(s?.attempts) && s.attempts.length ? { attempts: s.attempts.slice(0, 2).map(cleanAttempt) } : {}),
    ...(s?.status === "passed" && typeof s?.fixed_by === "string" && s.fixed_by ? { fixed_by: s.fixed_by.slice(0, 200) } : {}),
  }));
}

const ATTEMPT_STATUSES = ["passed", "failed", "timed_out"];
function cleanAttempt(a: any) {
  return {
    command: str(a?.command, 300) ?? "",
    exit_code: int(a?.exit_code),
    status: ATTEMPT_STATUSES.includes(a?.status) ? a.status : "failed",
    fix: str(a?.fix, 200),
  };
}


/** Final callback identity: must come from the recorded run and keep the SHA recorded at "running". */
export function finalBindingError(recorded_run_id: string | null, recorded_sha: string | null, f: any): string | null {
  if (recorded_run_id && String(recorded_run_id) !== String(f?.run_id)) return "run does not belong to this job";
  if (f?.source_sha != null && !/^[0-9a-f]{40}$/.test(String(f.source_sha))) return "bad source_sha";
  if (recorded_sha && f?.source_sha && f.source_sha !== recorded_sha)
    return "source_sha differs from the one recorded at the running callback";
  return null;
}

export const DEFAULT_WINDOW = { start: "2026-12-11T18:30:00.000Z", end: "2026-12-13T06:30:00.000Z" };
const ISO_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?Z$/;

/** Hackathon window from user input: both ISO UTC, start < end, at most 31 days. null = invalid. */
export function parseWindow(start: unknown, end: unknown): { start: string; end: string } | null {
  if (start == null && end == null) return { ...DEFAULT_WINDOW };
  if (typeof start !== "string" || typeof end !== "string" || !ISO_RE.test(start) || !ISO_RE.test(end)) return null;
  const a = Date.parse(start), b = Date.parse(end);
  if (!(a < b) || b - a > 31 * 86400000) return null;
  return { start: new Date(a).toISOString(), end: new Date(b).toISOString() };
}

const iso = (v: unknown) => (typeof v === "string" && ISO_RE.test(v) ? v : null);
const nat = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 ? (v as number) : 0);

/** Hackathon checks come from the trusted extract job; still keep typed fields only. */
export function sanitizeChecks(c: any) {
  if (!c || typeof c !== "object") return null;
  const k = c.commits;
  return {
    window: c.window && iso(c.window.start) && iso(c.window.end) ? { start: c.window.start, end: c.window.end } : null,
    commits: k && typeof k === "object" ? {
      total: nat(k.total), before: nat(k.before), inside: nat(k.inside), after: nat(k.after),
      state: ["all_in_window", "outside_window", "no_commits"].includes(k.state) ? k.state : "no_commits",
      first_at: iso(k.first_at), last_at: iso(k.last_at),
    } : null,
    license: c.license && typeof c.license === "object" ? { found: c.license.found === true, file: str(c.license.file, 80) } : null,
    quickstart: typeof c.quickstart === "boolean" ? c.quickstart : null,
  };
}

/** Public GitHub repository URL -> [owner, name] or null. */
export const REPO_RE = /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/;
export function parseRepoUrl(raw: unknown): [string, string] | null {
  const m = REPO_RE.exec(String(raw ?? "").trim());
  if (!m || m[2] === "." || m[2] === "..") return null;
  return [m[1], m[2]];
}

export const BLAMES = ["readme", "prerequisite", "environment"] as const;
export type Blame = (typeof BLAMES)[number];
/** Blame decided by the trusted publish job's rules; anything else is unknown. */
export const blameOf = (ff: any): Blame | null => (BLAMES.includes(ff?.blame) ? ff.blame : null);

// ---------- outcome model (P4) ----------
export const OUTCOMES = ["started", "smoke_passed", "security_selftest", "steps_passed", "readme_problem", "needs_tool", "inconclusive_runner", "not_verified", "no_quickstart", "started_inferred"] as const;
export type Outcome = (typeof OUTCOMES)[number];
export type StartedCold = "yes" | "no" | "unknown" | "not_applicable" | null;
export interface Proof { kind: "server" | "cli" | "tests" | "installed" | "security"; text: string; label?: string }

const INSTALL_PART = /^(?:sudo\s+)?(?:(?:npm|pnpm|yarn|bun)\s+(?:i|install|ci|add|run build|build)\b|(?:yarn|pnpm i)$|(?:pip3?|uv pip|pipx)\s+install\b|python3?\s+-m\s+pip\s+install\b|uv\s+(?:sync|add|tool install)\b|poetry\s+install\b|pipenv\s+install\b|conda\s+install\b|go\s+(?:install|get|mod download|build)\b|cargo\s+(?:install|build|fetch)\b|bundle\s+install\b|make(?:\s+[\w-]*(?:install|deps|dependencies|setup|build)[\w-]*)?$|(?:apt(?:-get)?|brew)\s+install\b)/i;
const TEST_PART = /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|(?:python3?\s+-m\s+)?pytest\b|go\s+test\b|cargo\s+test\b|make\s+(?:test|check)\b|tox\b|npx\s+(?:jest|vitest)\b)/i;
const NEUTRAL_PART = /^(?:cd|mkdir|cp|mv|rm|touch|export|echo|ls|source|\.|chmod|git\s+clone|cat)\b/i;
/** install | test | neutral | run for one README command (chained parts: the "strongest" part wins). */
export function commandKind(cmd: string): "install" | "test" | "neutral" | "run" {
  const parts = String(cmd).split(/&&|;|\|\|/).map((x) => x.trim().replace(/^\$\s+/, "")).filter(Boolean);
  if (parts.some((x) => !INSTALL_PART.test(x) && !TEST_PART.test(x) && !NEUTRAL_PART.test(x))) return "run";
  if (parts.some((x) => TEST_PART.test(x))) return "test";
  if (parts.some((x) => INSTALL_PART.test(x))) return "install";
  return "neutral";
}

/**
 * The one verdict every page shows, derived from the stored run (also for cards written before P4).
 * Only readme_problem and needs_tool are "did not start cold" (started_cold "no"); a runner fault or an
 * unfinished run is "Not decided" (started_cold "unknown") and never counts against the repository.
 */
/** Ship gate (judge plan W1): until the Prune full-README coverage pass is finished, only our own fixtures may get a
 * README verdict; any other repository's suspected README fault shows "not verified" (grey, not counted). */
export const README_COVERAGE_FINISHED = false;
export const README_VERDICT_REPOS = new Set(["tharun2075/coldstart-fixture", "tharun2075/coldstart-fixture-broken", "tharun2075/coldstart-fixture-evil"]);

/** Prune coverage pass (runner/extract.mjs): a second Prune call checks the draft plan against the full README.
 *  "complete" keeps the plan; "incomplete" means a failure can never be blamed on the README (not_verified, with
 *  the coverage reasons); "skipped" means Prune was unavailable, so today's rules apply. The receipt is noted as
 *  present only (never verified here, never copied). Numbers are what Prune reported. */
export const COVERAGE_VERDICTS = ["complete", "incomplete", "skipped"] as const;
export interface Coverage { verdict: (typeof COVERAGE_VERDICTS)[number]; prompt_version: string | null; reasons: string[];
  latency_ms: number | null; cache_hit: boolean | null; receipt_present: boolean; model: string | null; cost_usd: number | null }
const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : null);
export function sanitizeCoverage(c: any): Coverage | null {
  if (!c || typeof c !== "object" || !COVERAGE_VERDICTS.includes(c.verdict)) return null;
  return { verdict: c.verdict, prompt_version: str(c.prompt_version, 8),
    reasons: (Array.isArray(c.reasons) ? c.reasons : []).filter((r: unknown) => typeof r === "string").slice(0, 6).map((r: string) => r.slice(0, 240)),
    latency_ms: num(c.latency_ms) === null ? null : Math.round(c.latency_ms), cache_hit: typeof c.cache_hit === "boolean" ? c.cache_hit : null,
    receipt_present: c.receipt_present === true, model: str(c.model, 120), cost_usd: num(c.cost_usd) };
}
const repoKey = (p: any) => `${p?.repo?.owner ?? ""}/${p?.repo?.name ?? ""}`.toLowerCase();
/** P5: a third-party repository may get a red README verdict only with full proof, all of:
 *  1. Prune's coverage pass checked the plan against the full README and said "complete";
 *  2. the blame rule found the needed install absent from the full README text (absent_in_full_readme);
 *  3. 1-3 README lines with the failing command are quoted on the card;
 *  4. the blame is "readme" (never an environment / runner fault, which the rules decide first).
 *  Otherwise the card stays grey "not verified". Red stays rare: when in doubt, grey. */
export function thirdPartyRedProof(p: { first_failure?: any; coverage?: any }): boolean {
  const ff = p?.first_failure;
  if (!ff || blameOf(ff) !== "readme") return false;
  if (p?.coverage?.verdict !== "complete") return false;
  if (ff.absent_in_full_readme !== true) return false;
  const quoted = Array.isArray(ff.evidence) ? ff.evidence.filter((l: any) => typeof l?.text === "string" && l.text.trim()) : [];
  return quoted.length >= 1 && quoted.length <= 3;
}
/** P11: the runner proved the README's `cd` folder is absent at this commit (runner/publish.mjs absentCdBlame). */
export function absentCdProof(p: { first_failure?: any }): boolean {
  const ff = p?.first_failure;
  if (!ff || blameOf(ff) !== "readme" || ff.absent_at_commit !== true) return false;
  const quoted = Array.isArray(ff.evidence) ? ff.evidence.filter((l: any) => typeof l?.text === "string" && /^\s*cd\s/.test(l.text)) : [];
  return quoted.length === 1;
}
/** Grey reason for an incomplete coverage pass. When the README itself asks for a database, .env secrets, API keys or
 *  an outside account, say that plainly first (P8): it is the README's own requirement, not a ColdStart gap. */
const NEEDS_DB_OR_SECRETS = /\(database\)|\bdatabase\b|postgres|mysql|mongo|supabase|redis|sqlite|\.env\b|api[ _-]?keys?\b|secret|credential|access token/i;
const NEEDS_OUTSIDE = /\(external_service\)|metamask|wallet|oauth|firebase project|cloud account/i;
const NEEDS_DB = /\(database\)|\bdatabase\b|postgres|mysql|mongo|supabase|redis|sqlite/i;
/** P10: `secretsNeeded` (from the runner) lists .env keys with no usable value that our throwaway database does not
 *  fill. Only those make a row "needs secret keys"; a .env.example of localhost DB URLs is filled by the P9 service
 *  and is not grey for secrets. Undefined (runs before P10) keeps the old wording. */
export function coverageGreyReason(why: string, secretsNeeded?: unknown, services?: unknown): string {
  const ext = (r: string) => `${r} [category: external dependency]`;
  const tail = why ? ` (${why.slice(0, 200)})` : "";
  const plain = `not verified: Prune's coverage check found the plan incomplete${why ? ` (${why.slice(0, 220)})` : ""} [category: extraction defect]`;
  if (!Array.isArray(secretsNeeded)) {
    if (NEEDS_DB_OR_SECRETS.test(why)) return ext(`not verified: needs a database / secret keys the README lists; a judge would need them too${tail}`);
    if (NEEDS_OUTSIDE.test(why)) return ext(`not verified: needs an outside account or service the README lists; a judge would need it too${tail}`);
    return plain;
  }
  const keys = secretsNeeded.filter((k): k is string => typeof k === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k)).slice(0, 4);
  if (keys.length) return ext(`not verified: needs secret keys the README's .env lists with no default (${keys.join(", ")}); a judge would need them too${tail}`);
  if (NEEDS_OUTSIDE.test(why)) return ext(`not verified: needs an outside account or service the README lists; a judge would need it too${tail}`);
  const started = Array.isArray(services) && services.length > 0;
  if (NEEDS_DB.test(why) && !started) return ext(`not verified: needs a database the README lists that we could not start; a judge would need it too${tail}`);
  return plain;
}
/** P19 item 4: the failed step could not find a file it names (pip -r, python x.py, npm's package.json). Under an
 *  incomplete plan that is our plan running the step in the wrong folder, so the note says so before any secrets guess. */
const MISSING_FILE = /No such file or directory: '([^'\n]{1,120})'|can't open file '([^'\n]{1,160})'|ENOENT: no such file or directory, open '([^'\n]{1,160})'|Could not read package\.json/;
export function missingFileReason(ff: any): string | null {
  const m = MISSING_FILE.exec(String(ff?.log ?? "").slice(-4000));
  if (!m) return null;
  const file = (m[1] ?? m[2] ?? m[3] ?? "package.json").split("/").pop();
  const cmd = String(ff?.command ?? "").slice(0, 80);
  return `not verified: our plan ran '${cmd}' in a folder without '${file}'; that is the plan's fault, not the README's [category: extraction defect]`;
}

/** May this repository get a red README / needs-tool verdict? Only our fixtures until the coverage pass is done. */
export const readmeVerdictAllowed = (key: string) => README_COVERAGE_FINISHED || README_VERDICT_REPOS.has(String(key).toLowerCase());
export const EVIL_FIXTURE = "tharun2075/coldstart-fixture-evil";
/** W3: what a judge should do with a row, worded from the outcome. Never an automatic fail:
 *  even a red README fault is "flag for human review". */
export const JUDGE_ACTION: Record<Outcome, string> = {
  started: "Ran cold; open the app proof",
  smoke_passed: "CLI only; check the app by hand if it matters",
  steps_passed: "Installed only; check the app by hand if it matters",
  security_selftest: "Our own security fixture; nothing to judge",
  readme_problem: "Flag for human review: README step missing",
  needs_tool: "Flag for human review: README prerequisite missing",
  inconclusive_runner: "Not decided; check by hand",
  not_verified: "Not decided; check by hand",
  no_quickstart: "No run steps found",
  started_inferred: "Ran from the project's standard files, not README steps; open the app proof",
};
export function judgeAction(outcome: unknown): string | null {
  return (OUTCOMES as readonly unknown[]).includes(outcome) ? JUDGE_ACTION[outcome as Outcome] : null;
}

export const SMOKE_LABEL = "CLI/library smoke check passed, not an app start";

/** Card text when Prune Shield refuses a README as a prompt injection (same string in runner/extract.mjs). */
export const SHIELD_REASON = "README text was blocked by Prune Shield (prompt injection)";

/** P12: the card's words for a plan built from the project's standard files (same string in runner/infer.mjs). */
export const inferredNote = (from: string) => `README gives no run steps; we tried the standard way from ${from}`;
export const INFERRED_LABEL = "standard files, not README steps";
/** P18 fix 3: a step passed only after our runner fix: the app runs, but the README as written did not. */
export const FIXED_LABEL = "started after a runner fix, not the README as written";
const fixedNote = (steps: any[]): string | null => {
  const f = steps.find((x: any) => typeof x?.fixed_by === "string" && x.fixed_by);
  return f ? `the README command \`${String(f.command ?? "").slice(0, 80)}\` failed as written; it passed after our fix: ${String(f.fixed_by).slice(0, 160)}` : null;
};

/** P12: a run of the standard-files plan. Started only on a real HTTP answer below 400; any other end is grey
 *  no_quickstart ("standard start also failed"), never a README fault, because the README gave no steps to blame. */
function inferredVerdict(p: any, st: string): { outcome: Outcome; started_cold: StartedCold; proof: Proof | null; reason: string | null } {
  const safety = [p.inferred?.reason, p.error].map((x) => String(x ?? "")).find((x) => /not run for safety/.test(x));
  if (st === "incomplete" && safety)
    return { outcome: "not_verified", started_cold: "unknown", proof: null,
      reason: `Not verified: ${safety.replace(/^not verified: /i, "").slice(0, 200)}` };
  const note = inferredNote(str(p.inferred?.from, 200) ?? "the project's files");
  const steps = (p.steps ?? []).filter((x: any) => x?.status === "passed" && x?.kind !== "materialize" && !x?.setup);
  const srv = st === "passed" ? steps.find((x: any) => x.kind === "server") : null;
  const ce = srv ? compileErrors(p) : null;
  if (ce) return { outcome: "not_verified", started_cold: "unknown", proof: null, reason: ce };
  if (srv && answeredOk(srv) && srv.still_up === false)
    return { outcome: "not_verified", started_cold: "unknown", proof: null, reason: stoppedReason(srv) };
  if (srv && answeredOk(srv))
    return { outcome: "started_inferred", started_cold: "not_applicable", reason: note, proof: { kind: "server",
      text: `server answered HTTP ${srv.http_status} at ${srv.ready_url_hit || srv.ready_url || "the local URL"}`, label: INFERRED_LABEL } };
  const bad = (p.steps ?? []).find((x: any) => x?.kind === "server" && Number.isInteger(x?.http_status) && x.http_status >= 400);
  const why = str(p.inferred?.reason, 200) ?? (bad ? `the server answered HTTP ${bad.http_status}`
    : st === "passed" ? "no server answered" : str(p.first_failure?.reason, 200) ?? (p.error ? String(p.error).slice(0, 200) : "the run did not finish"));
  // P18 0e: a start candidate existed (p.inferred.from), so "no quickstart" would be wrong: we tried and could not verify.
  if (str(p.inferred?.from, 200)) return { outcome: "not_verified", started_cold: "unknown", proof: null,
    reason: `not verified: README gives no run steps; the standard start from ${str(p.inferred.from, 200)} did not verify (${why})` };
  return { outcome: "no_quickstart", started_cold: "not_applicable", proof: null, reason: `no_quickstart: standard start also failed (${why})` };
}

/** P17: a dev server can answer HTTP 200 while its bundler reports compile errors (webpack "compiled with 63 errors").
 *  That page is an error overlay, not the app: the card is grey with the count, never green. */
export function compileErrors(p: any): string | null {
  for (const x of p?.steps ?? []) {
    if (typeof x?.compile_error === "string" && x.compile_error)
      return `the dev server answered but the build reported an error ("${x.compile_error.slice(0, 120)}"); startup not verified`;
    const t = String(x?.log_tail ?? "");
    const m = /compiled with (\d+) errors?/i.exec(t);
    if (m && Number(m[1]) > 0) return `the dev server answered but the build reported ${m[1]} compile error${m[1] === "1" ? "" : "s"}; startup not verified`;
    if (/Failed to compile/.test(t)) return "the dev server answered but the build said \"Failed to compile\"; startup not verified";
    const o = compileErrorText(t);
    if (o) return `the dev server answered but the build reported an error ("${o.slice(0, 120)}"); startup not verified`;
  }
  return null;
}

/** P18: same rules as runner/execute.mjs compileErrorIn (bundler error lines that mean the page is an error overlay). */
export function compileErrorText(t: string): string | null {
  const m = /compiled with ([1-9]\d*) errors?/i.exec(t) ?? /Failed to compile[^\n]*/.exec(t) ?? /\[vite\] Internal server error[^\n]*/.exec(t)
    ?? /\[plugin:vite:[\w-]+\][^\n]*/.exec(t) ?? /Build failed with [1-9]\d* errors?[^\n]*/.exec(t) ?? /✘ \[ERROR\][^\n]*/.exec(t)
    ?? /Module not found: (?:Error|Can't resolve)[^\n]*/.exec(t);
  return m ? m[0].trim().slice(0, 200) : null;
}

/** P18: green needs a 2xx/3xx answer; a 1xx is not a page. */
const answeredOk = (s: any) => Number.isInteger(s?.http_status) && s.http_status >= 200 && s.http_status < 400;
const stoppedReason = (s: any) => `the server answered HTTP ${s.http_status} once but ${Number.isInteger(s.recheck_status) && s.recheck_status > 0
  ? `answered HTTP ${s.recheck_status}` : "no longer answered"} a few seconds later; startup not verified`;

/** P17: the README installs but never starts; ColdStart appended the standard start step (step.inferred). */
export const APPENDED_START_NOTE = "README installs but never starts the app; ColdStart added the standard start step";

export function verdictOf(p: { status?: string; steps?: any[]; first_failure?: any; error?: string | null; repo?: any; coverage?: any; secrets_needed?: unknown; services?: unknown; inferred?: any }):
  { outcome: Outcome | null; started_cold: StartedCold; proof: Proof | null; reason: string | null } {
  const st = p?.status ?? "";
  if (!TERMINAL.includes(st)) return { outcome: null, started_cold: null, proof: null, reason: null };
  if (p?.inferred && p.error !== SHIELD_REASON) return inferredVerdict(p, st);
  if (st === "no_quickstart") return { outcome: "no_quickstart", started_cold: "not_applicable", proof: null, reason: null };
  // P19: the probe saw something that is not this step's real page (unbuilt source, off-host redirect, stale port):
  // grey, never started and never a README failure.
  const pn = (p.steps ?? []).find((x: any) => typeof x?.probe_note === "string" && x.probe_note); // a run command's probe counts too
  if (pn) return { outcome: "not_verified", started_cold: "unknown", proof: null, reason: `${pn.probe_note.slice(0, 200)}; startup not verified` };
  if (st === "passed" && repoKey(p) === EVIL_FIXTURE) {
    // Our security fixture: each step is an attack that exits 0 only when it was denied. Never "starts cold".
    const denied = (p.steps ?? []).map((x: any) => (String(x?.log_tail ?? "").match(/^DENIED:/gm) ?? []).length).reduce((a: number, b: number) => a + b, 0);
    return { outcome: "security_selftest", started_cold: "not_applicable", reason: null,
      proof: { kind: "security", text: `security self-test: ${denied} attempts denied`, label: "our own attack fixture, not an app start" } };
  }
  if (st === "passed") {
    // A written README file is setup, never the proof: only command and server steps decide the outcome.
    const steps = (p.steps ?? []).filter((x: any) => x?.status === "passed" && x?.kind !== "materialize" && !x?.setup);
    const srv = steps.find((x: any) => x.kind === "server");
    if (srv) {
      const url = srv.ready_url_hit || srv.ready_url || "the local URL";
      if (!Number.isInteger(srv.http_status)) return { outcome: "not_verified", started_cold: "unknown", proof: null,
        reason: "legacy result, startup not verified: this run is older than ColdStart's HTTP status record" };
      if (!answeredOk(srv)) return { outcome: "not_verified", started_cold: "unknown", proof: null,
        reason: `the server answered HTTP ${srv.http_status} at ${url}, so the page did not load; startup not verified` };
      if (srv.still_up === false) return { outcome: "not_verified", started_cold: "unknown", proof: null, reason: stoppedReason(srv) };
      const ce = compileErrors(p);
      if (ce) return { outcome: "not_verified", started_cold: "unknown", proof: null, reason: ce };
      if (srv.inferred) return { outcome: "started_inferred", started_cold: "not_applicable", reason: APPENDED_START_NOTE,
        proof: { kind: "server", text: `server answered HTTP ${srv.http_status} at ${url}`, label: INFERRED_LABEL } };
      const fixed = fixedNote(steps);
      if (fixed) return { outcome: "started_inferred", started_cold: "not_applicable", reason: fixed,
        proof: { kind: "server", text: `server answered HTTP ${srv.http_status} at ${url}`, label: FIXED_LABEL } };
      return { outcome: "started", started_cold: "yes", reason: null, proof: { kind: "server", text: `server answered HTTP ${srv.http_status} at ${url}` } };
    }
    const kinds = steps.map((x: any) => commandKind(x.command ?? ""));
    const last = [...steps].reverse().find((x: any, i: number) => kinds[steps.length - 1 - i] === "run");
    // "started" needs an HTTP probe; an exit-0 command is only a smoke check, counted on its own.
    if (last) return { outcome: "smoke_passed", started_cold: "not_applicable", reason: fixedNote(steps), proof: { kind: "cli",
      text: `${kinds.includes("install") ? "install + " : ""}${String(last.command).slice(0, 120)} exited 0`, label: SMOKE_LABEL } };
    const tests = kinds.includes("test");
    return { outcome: "steps_passed", started_cold: "not_applicable", reason: fixedNote(steps), proof: { kind: tests ? "tests" : "installed",
      text: tests ? "installed / tests passed: the README's install and test commands exited 0; nothing was started"
        : "installed: the README's install commands exited 0; nothing was started" } };
  }
  if (st === "incomplete" && p.error === SHIELD_REASON)
    return { outcome: "not_verified", started_cold: "unknown", proof: null, reason: SHIELD_REASON };
  // The app's server was up but answered only HTTP >= 500: say what it answered, never "time limit". Grey, because an
  // app error after the README's steps ran is not proven to be the README's fault.
  const srvErr = st === "failed" ? (p.steps ?? []).find((x: any) => x?.kind === "server" && x?.status === "failed" && Number.isInteger(x?.http_status) && x.http_status >= 500) : null;
  if (srvErr) return { outcome: "not_verified", started_cold: "unknown", proof: null,
    reason: `server answered HTTP ${srvErr.http_status} at ${srvErr.ready_url_hit || srvErr.ready_url || "the local URL"}: the app started but errored; not proven to be the README's fault` };
  const b = st === "failed" ? blameOf(p.first_failure) : null;
  // P17: a step ColdStart added (inferred start) failing is our guess failing, never the README's fault.
  if (st === "failed" && Number.isInteger(p.first_failure?.index) && (p.steps ?? []).some((x: any) => x?.inferred && x?.index === p.first_failure.index))
    return { outcome: "not_verified", started_cold: "unknown", proof: null,
      reason: `${APPENDED_START_NOTE}, and that added step failed: ${str(p.first_failure?.reason, 200) || "no detail"}` };
  // P17 fix 5: our runner gives repository code no Docker daemon; that is our limit, never the README's, whatever coverage said.
  if (st === "failed" && b === "environment" && /Docker daemon/.test(String(p.first_failure?.reason ?? "")))
    return { outcome: "inconclusive_runner", started_cold: "unknown", proof: null, reason: str(p.first_failure?.reason, 300) };
  // P17/P18: red needs the planner's full-README check: coverage missing, skipped (Prune unavailable) or anything but
  // "complete" means nobody checked the plan against the README, so no red from a cd line or a quoted prerequisite.
  const unchecked = p.coverage?.verdict !== "complete" && !README_VERDICT_REPOS.has(repoKey(p));
  // Coverage said the plan is not a fair test of the README: never blame the README (or call a tool missing) for it.
  // On any failed run an incomplete coverage result is grey not_verified (it never touches a passing run).
  // Our own known-fault fixtures are exempt: their README fault is ground truth we wrote, and coverage v1 reports
  // "the README forgets X" as incomplete (live 2026-12-11, card db9gz7wuyrwa), which is the fault itself, not a bad plan.
  if (st === "failed" && p.coverage?.verdict === "incomplete" && !README_VERDICT_REPOS.has(repoKey(p))) {
    const why = (Array.isArray(p.coverage.reasons) ? p.coverage.reasons : []).filter((r: unknown) => typeof r === "string").slice(0, 3).join("; ");
    return { outcome: "not_verified", started_cold: "unknown", proof: null, reason: missingFileReason(p.first_failure) ?? coverageGreyReason(why, p.secrets_needed, p.services) };
  }
  // P11: a README `cd X` into a folder absent at this commit, quoted; P18: only after the coverage guard above.
  if (st === "failed" && absentCdProof(p) && !unchecked)
    return { outcome: "readme_problem", started_cold: "no", proof: null, reason: str(p.first_failure?.reason, 300) };
  if (b === "readme") {
    if (readmeVerdictAllowed(repoKey(p)) || (thirdPartyRedProof(p) && !unchecked))
      return { outcome: "readme_problem", started_cold: "no", proof: null, reason: str(p.first_failure?.reason, 300) };
    return { outcome: "not_verified", started_cold: "unknown", proof: null,
      reason: `README problem suspected, not verified: ${str(p.first_failure?.reason, 200) || "a README command failed"}` };
  }
  if (b === "prerequisite") {
    // Same gate as README blame, unless a README prerequisite line is quoted as evidence.
    const quoted = Array.isArray(p.first_failure?.evidence) && p.first_failure.evidence.some((l: any) => typeof l?.text === "string" && l.text);
    if ((quoted && !unchecked) || readmeVerdictAllowed(repoKey(p))) return { outcome: "needs_tool", started_cold: "no", proof: null, reason: str(p.first_failure?.reason, 300) };
    return { outcome: "not_verified", started_cold: "unknown", proof: null,
      reason: `missing tool suspected, not verified: ${str(p.first_failure?.reason, 200) || "a README command was not found"}` };
  }
  const why = b === "environment" ? str(p.first_failure?.reason, 300)
    : st === "failed" ? "our runner could not decide who is at fault (no recorded blame)"
    : /^our runner: /.test(String(p.error ?? "")) ? String(p.error).slice(0, 200) // already says it is our side
    : `our runner could not finish the run${p.error ? `: ${String(p.error).slice(0, 200)}` : ""}`;
  return { outcome: "inconclusive_runner", started_cold: "unknown", proof: null, reason: why };
}

/** Honest counts by outcome. inconclusive_runner is never counted against a repository.
 *  Legacy keys kept for older clients: started_cold = started, failed_cold = readme_problem + needs_tool,
 *  runner_problem = incomplete = inconclusive_runner. */
export function galleryCounts(rows: { outcome?: string | null; provider?: string | null }[]) {
  const n = (o: Outcome) => rows.filter((r) => r.outcome === o).length;
  const c = { total: rows.length, started: n("started"), smoke_passed: n("smoke_passed"), security_selftest: n("security_selftest"), steps_passed: n("steps_passed"), readme_problem: n("readme_problem"),
    needs_tool: n("needs_tool"), inconclusive_runner: n("inconclusive_runner"), not_verified: n("not_verified"), no_quickstart: n("no_quickstart"),
    started_inferred: n("started_inferred"), answered_by_prune: rows.filter((r) => r.provider === "prune").length };
  return { ...c, started_cold: c.started, failed_cold: c.readme_problem + c.needs_tool, runner_problem: c.inconclusive_runner,
    incomplete: c.inconclusive_runner };
}

/** Fueler proof-of-work export for one finished card. Text only; ColdStart never posts to Fueler. */
export function fuelerExport(p: any, origin: string) {
  const repo = `${p?.repo?.owner}/${p?.repo?.name}`;
  const sha = typeof p?.repo?.sha === "string" ? p.repo.sha : null;
  const v = verdictOf(p);
  const verdict = v.started_cold;
  const ff = p?.first_failure ?? null;
  const first_failure = ff ? { step: Number(ff.index) + 1, command: String(ff.command ?? ""), exit_code: ff.exit_code ?? null } : null;
  const card_url = `${origin}/c/${p.job_id}`;
  const word = v.outcome === "started" ? "starts cold" : v.outcome === "started_inferred" ? "starts from its standard files (README gives no run steps)" : v.outcome === "smoke_passed" ? "passes a CLI smoke check (not an app start)"
    : v.outcome === "security_selftest" ? "security self-test passed" : verdict === "no" ? "fails cold" : v.outcome === "steps_passed" ? "installs (nothing started)"
    : v.outcome === "no_quickstart" ? "no run steps found" : "not decided";
  const title = `ColdStart check: ${repo} ${word}`;
  const lines = [
    `### ${title}`,
    ``,
    `- Repository: https://github.com/${repo}${sha ? ` at commit ${sha.slice(0, 12)}` : ""}`,
    `- Verdict: ${v.outcome ?? "running"}, started cold **${verdict ?? "unknown"}**${v.proof ? ` (${scrubRunner(v.proof.text)})` : ""} (README quickstart run on a clean GitHub Actions machine)`,
    `- Steps run: ${(p?.steps ?? []).length}`,
    first_failure ? `- First failure: step ${first_failure.step}, \`${first_failure.command}\` exited ${first_failure.exit_code ?? "without a code"}` : `- First failure: none`,
    `- Evidence card: ${card_url}`,
  ];
  return {
    schema: "coldstart.fueler.v1", title, repo, repo_url: `https://github.com/${repo}`, sha, verdict, outcome: v.outcome,
    status: p?.status ?? null, first_failure, card_url, finished_at: p?.updated_at ?? null,
    markdown: lines.join("\n"),
    add_to_fueler: "https://fueler.io",
    note: "Copy this into your Fueler proof-of-work profile yourself. ColdStart does not post to Fueler.",
  };
}
