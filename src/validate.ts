// Pure validation helpers shared by the Worker and the Store (unit-tested in test/).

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


export const JPEG_RE = /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/;
export const str = (v: unknown, n: number) => (typeof v === "string" ? v.slice(0, n) : null);
const int = (v: unknown) => (Number.isInteger(v) ? (v as number) : null);

/** Final steps come from the untrusted execute job via the publisher: keep allowlisted, typed fields only. */
export function sanitizeSteps(steps: any[]) {
  return steps.slice(0, 6).map((s: any, i: number) => ({
    index: i,
    title: str(s?.title, 200) ?? `Step ${i + 1}`,
    command: str(s?.command, 1000) ?? "",
    cwd: str(s?.cwd, 200) ?? ".",
    kind: s?.kind === "server" ? "server" : "command",
    ready_url: str(s?.ready_url, 200),
    status: STEP_STATUSES.includes(s?.status) ? s.status : "not_run",
    exit_code: int(s?.exit_code),
    duration_ms: int(s?.duration_ms),
    log_tail: (str(s?.log_tail, 1_000_000) ?? "").slice(-MAX_LOG),
    screenshot: typeof s?.screenshot === "string" && JPEG_RE.test(s.screenshot) ? s.screenshot : null,
    ran_in: typeof s?.ran_in === "string" && /^[~/][\w./@+-]*$/.test(s.ran_in) ? s.ran_in.slice(0, 200) : null,
  }));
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

/** Honest counts for the landing page: an environment fault (ours) is never counted against the repo.
 *  Runner problems = failures we blame on our runner + runs that ended incomplete. */
export function galleryCounts(rows: { status?: string; started_cold: string | null; first_failure?: any; provider?: string | null }[]) {
  const failed = rows.filter((r) => r.started_cold === "no");
  const by = (b: Blame) => failed.filter((r) => blameOf(r.first_failure) === b).length;
  return { total: rows.length, started_cold: rows.filter((r) => r.started_cold === "yes").length,
    readme_problem: failed.filter((r) => { const b = blameOf(r.first_failure); return b === "readme" || b === null; }).length,
    needs_tool: by("prerequisite"),
    runner_problem: by("environment") + rows.filter((r) => r.started_cold !== "yes" && r.started_cold !== "no" && r.status !== "no_quickstart").length,
    no_quickstart: rows.filter((r) => r.status === "no_quickstart").length,
    failed_cold: failed.length,
    incomplete: rows.filter((r) => r.started_cold !== "yes" && r.started_cold !== "no").length,
    answered_by_prune: rows.filter((r) => r.provider === "prune").length };
}

/** Fueler proof-of-work export for one finished card. Text only; ColdStart never posts to Fueler. */
export function fuelerExport(p: any, origin: string) {
  const repo = `${p?.repo?.owner}/${p?.repo?.name}`;
  const sha = typeof p?.repo?.sha === "string" ? p.repo.sha : null;
  const verdict = p?.started_cold ?? null;
  const ff = p?.first_failure ?? null;
  const first_failure = ff ? { step: Number(ff.index) + 1, command: String(ff.command ?? ""), exit_code: ff.exit_code ?? null } : null;
  const card_url = `${origin}/c/${p.job_id}`;
  const word = verdict === "yes" ? "starts cold" : verdict === "no" ? "fails cold" : "incomplete run";
  const title = `ColdStart check: ${repo} ${word}`;
  const lines = [
    `### ${title}`,
    ``,
    `- Repository: https://github.com/${repo}${sha ? ` at commit ${sha.slice(0, 12)}` : ""}`,
    `- Verdict: started cold **${verdict ?? "unknown"}** (README quickstart run on a clean GitHub Actions machine)`,
    `- Steps run: ${(p?.steps ?? []).length}`,
    first_failure ? `- First failure: step ${first_failure.step}, \`${first_failure.command}\` exited ${first_failure.exit_code ?? "without a code"}` : `- First failure: none`,
    `- Evidence card: ${card_url}`,
  ];
  return {
    schema: "coldstart.fueler.v1", title, repo, repo_url: `https://github.com/${repo}`, sha, verdict,
    status: p?.status ?? null, first_failure, card_url, finished_at: p?.updated_at ?? null,
    markdown: lines.join("\n"),
    add_to_fueler: "https://fueler.io",
    note: "Copy this into your Fueler proof-of-work profile yourself. ColdStart does not post to Fueler.",
  };
}
