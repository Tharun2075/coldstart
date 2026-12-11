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
