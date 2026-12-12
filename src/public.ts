// Public projections and response headers (P4 step 5b, ArgosX scan).
// Every public JSON body is built here from an explicit allowlist: a field reaches the internet only
// when a page renders it or it is evidence a judge can verify. Internal fields (run_id, run_attempt,
// batch_id, card_url, IP-derived data, extraction attempts and rejected commands, schema internals) never do.
import { BRIEF_HIDDEN, sanitizeBrief, blameOf, galleryCounts, sanitizeFile, judgeAction, readmeVerdictAllowed, sanitizeCoverage, SMOKE_LABEL, str, thirdPartyRedProof, absentCdProof, verdictOf } from "./validate.ts";
import { scrubRunner } from "./scrub.ts";

/** Runner home paths say nothing to a reader and map our machine layout: /home/coldstart/ws/x -> ~/ws/x. */
export function scrubPaths(s: unknown): string {
  return String(s ?? "").replace(/\/home\/(?:runner|coldstart)(?=\/|\b)/g, "~").replace(/\/Users\/[\w.-]+(?=\/)/g, "~");
}
const scrubbed = (v: unknown, n: number) => (typeof v === "string" ? scrubPaths(v).slice(0, n) : null);
/** Runner output (logs, errors, reasons, probe lines) also loses runner-internal addresses; README commands keep theirs. */
const runnerText = (v: unknown, n = 1_000_000) => (typeof v === "string" ? scrubRunner(scrubPaths(v)).slice(0, n) : null);
const publicProof = (pr: any) => (pr ? { ...pr, text: runnerText(pr.text, 300) } : null);
const evidenceLines = (v: unknown) => (Array.isArray(v) ? v.slice(0, 3)
  .filter((l) => Number.isInteger(l?.n) && typeof l?.text === "string")
  .map((l) => ({ n: l.n as number, text: scrubPaths(l.text).slice(0, 200) })) : []);

function publicStep(s: any) {
  return {
    index: s?.index, title: str(s?.title, 200), command: scrubbed(s?.command, 1000), cwd: str(s?.cwd, 200), kind: s?.kind,
    ready_url: str(s?.ready_url, 200), ready_url_hit: runnerText(s?.ready_url_hit, 200),
    http_status: Number.isInteger(s?.http_status) ? s.http_status : null,
    status: s?.status ?? "pending", exit_code: Number.isInteger(s?.exit_code) ? s.exit_code : null,
    duration_ms: Number.isInteger(s?.duration_ms) ? s.duration_ms : null,
    log_tail: runnerText(s?.log_tail ?? "") ?? "", screenshot: typeof s?.screenshot === "string" ? s.screenshot : null,
    ...(s?.kind === "materialize" && sanitizeFile(s?.file) ? { file: sanitizeFile(s.file) } : {}),
    ...(s?.setup === true ? { setup: true } : {}),
    ...(s?.inferred === true ? { inferred: true } : {}),
  };
}

const RED = ["readme_problem", "needs_tool"];
/** The blame a page may show is decided by the outcome: a gated README / tool suspicion is never shown as a fault. */
function shownBlame(f: any, outcome: string | null) {
  const b = blameOf(f);
  if (b === "readme") return outcome === "readme_problem" ? b : null;
  if (b === "prerequisite") return outcome === "needs_tool" ? b : null;
  return b;
}

function publicFailure(f: any, outcome: string | null) {
  if (!f) return null;
  return {
    index: Number.isInteger(f.index) ? f.index : 0, title: str(f.title, 200), command: scrubbed(f.command, 1000),
    exit_code: Number.isInteger(f.exit_code) ? f.exit_code : null, status: str(f.status, 20),
    log: runnerText(f.log, 4000), suggestion: outcome === "readme_problem" ? scrubbed(f.suggestion, 300) : null,
    blame: shownBlame(f, outcome), tone: RED.includes(outcome ?? "") ? "fault" : "undecided", reason: runnerText(f.reason, 300), blame_note: scrubbed(f.blame_note, 300),
    evidence: evidenceLines(f.evidence), evidence_note: scrubbed(f.evidence_note, 300),
  };
}

const TERMINAL_DONE = ["passed", "failed", "incomplete"];
const ms = (a: unknown, b: unknown) => {
  const x = Date.parse(String(a ?? "")), y = Date.parse(String(b ?? ""));
  return Number.isFinite(x) && Number.isFinite(y) && y >= x ? y - x : undefined;
};

/** W3 run manifest: only fields this run really recorded; a missing one is left out, never guessed.
 *  commit_sha (extracted SHA), readme_sha256 (first 12 hex of the README GitHub serves at that SHA, hashed by
 *  the trusted publish job), tools (baseline versions read before any repo code), timing (server clock:
 *  queue_ms waiting for a free runner slot, start_ms GitHub Actions start + README read + step plan,
 *  exec_ms sum of the runner's measured step times, total_ms request to final result), probe (the HTTP check). */
export function runManifest(p: any) {
  const m: Record<string, unknown> = {};
  if (typeof p?.repo?.sha === "string" && /^[0-9a-f]{40}$/.test(p.repo.sha)) m.commit_sha = p.repo.sha;
  if (typeof p?.readme_sha256 === "string" && /^[0-9a-f]{64}$/.test(p.readme_sha256)) m.readme_sha256 = p.readme_sha256.slice(0, 12);
  if (typeof p?.machine === "string" && p.machine) m.tools = str(p.machine, 300);
  const t = p?.timing ?? {}, steps: any[] = Array.isArray(p?.steps) ? p.steps : [];
  const timing: Record<string, number> = {};
  const q = ms(p?.created_at, t.dispatched_at); if (q !== undefined) timing.queue_ms = q;
  const st = ms(t.dispatched_at, t.running_at); if (st !== undefined) timing.start_ms = st;
  const timed = steps.filter((s) => Number.isInteger(s?.duration_ms));
  if (timed.length && TERMINAL_DONE.includes(p?.status)) timing.exec_ms = timed.reduce((a, s) => a + s.duration_ms, 0);
  const tot = ms(p?.created_at, t.finished_at); if (tot !== undefined) timing.total_ms = tot;
  if (Object.keys(timing).length) m.timing = timing;
  if (TERMINAL_DONE.includes(p?.status) && steps.length) {
    const srv = steps.find((s) => s?.kind === "server");
    if (!srv) m.probe = { result: "not probed: the README plan has no server step" };
    else if (Number.isInteger(srv.http_status)) m.probe = { result: `HTTP ${srv.http_status}`, at: runnerText(srv.ready_url_hit ?? srv.ready_url, 200) };
    else m.probe = { result: `no HTTP answer recorded (server step ${str(srv.status, 20) || "not run"})` };
  }
  return Object.keys(m).length ? m : null;
}

/** GET /api/cards/:id and GET /api/jobs/:id: what card.js renders, nothing more. */
export function publicCard(p: any, ahead?: number) {
  const v = verdictOf(p);
  const ex = p?.extraction ?? null;
  return {
    job_id: p.job_id, status: p.status, state_version: p.state_version,
    outcome: v.outcome, started_cold: v.started_cold, proof: publicProof(v.proof), verdict_reason: runnerText(v.reason),
    judge_action: judgeAction(v.outcome), manifest: runManifest(p),
    ...(ahead !== undefined ? { ahead } : {}),
    repo: { url: p.repo?.url, owner: p.repo?.owner, name: p.repo?.name, sha: p.repo?.sha ?? null },
    window: p.window ?? null, checks: p.checks ?? null,
    // Evidence: who extracted the steps (Prune receipt fields are the Prune-track proof).
    extraction: ex ? { provider: str(ex.provider, 40), model: str(ex.model, 120), routed_model: str(ex.routed_model, 120),
      gateway_provider: str(ex.gateway_provider, 40), cache_hit: typeof ex.cache_hit === "boolean" ? ex.cache_hit : null,
      latency_ms: Number.isFinite(ex.latency_ms) ? ex.latency_ms : null, receipt_signature: str(ex.receipt_signature, 16),
      cost_usd: Number.isFinite(ex.cost_usd) ? ex.cost_usd : null,
      cost_without_prune_usd: Number.isFinite(ex.cost_without_prune_usd) ? ex.cost_without_prune_usd : null,
      plan_reused_at: str(ex.plan_reused_at, 40),
      readme_url: str(ex.readme_url, 300) } : null,
    // Evidence: Prune's coverage check of the plan against the full README (verdict, reasons, latency, cache, receipt present).
    coverage: sanitizeCoverage(p.coverage),
    // What ColdStart changed in the README's plan and why (never a proof); shown so a reader can check it.
    inferred: p.inferred && typeof p.inferred.from === "string" ? { from: runnerText(p.inferred.from, 200), note: runnerText(p.inferred.note, 300) } : null,
    runner_notes: (Array.isArray(p.runner_notes) ? p.runner_notes : []).map((n: unknown) => runnerText(n, 300)).filter(Boolean),
    steps: (p.steps ?? []).map(publicStep),
    first_failure: publicFailure(p.first_failure, v.outcome),
    final_screenshot: typeof p.final_screenshot === "string" ? p.final_screenshot : null,
    // Evidence: the public GitHub Actions log anyone can open to check this card.
    run_url: typeof p.run_url === "string" && p.run_url.startsWith("https://github.com/") ? p.run_url : null,
    machine: str(p.machine, 300), error: runnerText(p.error, 2000), needs_review: !!p.needs_review, updated_at: p.updated_at,
    // P14: plain-text facts for a judge on every card the run could not prove green (card.js renders with textContent).
    judge_brief: BRIEF_HIDDEN.includes(v.outcome ?? "") ? null : sanitizeBrief(p.judge_brief, runnerText),
  };
}

/** Compact row for the gallery and batch tables (no logs, no screenshots, no internal ids). */
export function publicRow(p: any, ahead = 0) {
  const v = verdictOf(p);
  const ff = p.first_failure;
  return {
    job_id: p.job_id, repo: `${p.repo.owner}/${p.repo.name}`, repo_url: p.repo.url, sha: p.repo.sha,
    status: p.status, outcome: v.outcome, started_cold: v.started_cold, proof: publicProof(v.proof),
    verdict_reason: runnerText(v.reason, 200), judge_action: judgeAction(v.outcome), ahead,
    first_failure: ff ? { index: ff.index, command: scrubbed(ff.command, 300), exit_code: ff.exit_code ?? null, status: str(ff.status, 20),
      line: runnerText(String(ff.log ?? "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, ""))!.trim().split("\n").filter(Boolean).pop()?.slice(0, 200) ?? null,
      blame: shownBlame(ff, v.outcome), reason: runnerText(ff.reason, 200),
      evidence_quoted: Array.isArray(ff.evidence) && ff.evidence.length > 0,
      ...(v.outcome === "readme_problem" ? { evidence: evidenceLines(ff.evidence), red_proof: thirdPartyRedProof(p) || absentCdProof(p) } : {}) } : null,
    steps: (p.steps ?? []).map((s: any) => ({ command: scrubbed(s.command, 300), status: s.status ?? "pending" })),
    commits: p.checks?.commits ?? null, license: p.checks?.license?.found ?? null, quickstart: p.checks?.quickstart ?? null,
    provider: p.extraction?.provider ?? null, has_screenshot: !!p.final_screenshot, updated_at: p.updated_at,
  };
}

/** Keys a gallery row may carry; a stored KV document written before the allowlist is cut down to these on read.
 *  started_cold is left out: the gallery shows the outcome chip, and started_cold only restates it (ArgosX low). */
export const PUBLIC_ROW_KEYS = ["job_id", "repo", "repo_url", "sha", "status", "outcome", "proof", "verdict_reason", "judge_action", "ahead",
  "first_failure", "steps", "commits", "license", "quickstart", "provider", "has_screenshot", "updated_at"] as const;
export function publicGalleryDoc(doc: any) {
  const rows = (Array.isArray(doc?.rows) ? doc.rows : []).map((r: any) => {
    const o: Record<string, unknown> = {};
    for (const k of PUBLIC_ROW_KEYS) if (r?.[k] !== undefined) o[k] = r[k];
    if (!o.outcome) Object.assign(o, { outcome: "not_verified", proof: null,
      verdict_reason: "legacy result, startup not verified" }); // snapshot written before the outcome model
    // Rows frozen before the runner-value scrub: clean their runner output on read.
    if (o.proof) o.proof = publicProof(o.proof);
    if (typeof o.verdict_reason === "string") o.verdict_reason = runnerText(o.verdict_reason, 200);
    const ff = o.first_failure as any;
    if (ff && typeof ff === "object") o.first_failure = { ...ff, line: runnerText(ff.line, 200), reason: runnerText(ff.reason, 200) };
    const g = gateStoredRow(o);
    return { ...g, judge_action: judgeAction(g.outcome) }; // worded from the outcome after today's gates
  });
  return { generated_at: doc?.generated_at ?? null, counts: galleryCounts(rows as any), rows };
}

/** A stored row is a snapshot: re-apply today's gates on read instead of trusting its outcome. */
export function gateStoredRow(o: Record<string, any>) {
  const ff = o.first_failure && typeof o.first_failure === "object" ? { ...o.first_failure } : null;
  const allowed = readmeVerdictAllowed(String(o.repo ?? ""));
  const grey = (why: string) => {
    if (ff) { if (ff.blame === "readme" || ff.blame === "prerequisite") ff.blame = null; }
    return { ...o, first_failure: ff, outcome: "not_verified", started_cold: "unknown", proof: null, verdict_reason: why };
  };
  // P19: a probe note (unbuilt page, off-host redirect, stale port) keeps the row grey whatever it stored.
  const pn = Array.isArray(o.steps) ? o.steps.find((s: any) => typeof s?.probe_note === "string" && s.probe_note) : null;
  if (pn && o.outcome !== "not_verified") return grey(`${String(pn.probe_note).slice(0, 200)}; startup not verified`);
  // A third-party red row keeps red only when the card-time full-proof check held (red_proof) and it quotes README lines.
  const proven = ff?.red_proof === true && Array.isArray(ff?.evidence) && ff.evidence.length > 0;
  if (o.outcome === "readme_problem" && !allowed && !proven)
    return grey(`README problem suspected, not verified: ${String(ff?.reason ?? "a README command failed").slice(0, 200)}`);
  if (o.outcome === "needs_tool" && !allowed && !ff?.evidence_quoted)
    return grey(`missing tool suspected, not verified: ${String(ff?.reason ?? "a README command was not found").slice(0, 200)}`);
  if (o.outcome === "started" && o.proof?.kind === "cli")
    return { ...o, outcome: "smoke_passed", started_cold: "not_applicable", proof: { ...o.proof, label: SMOKE_LABEL } };
  if (ff && !RED.includes(o.outcome) && (ff.blame === "readme" || ff.blame === "prerequisite")) return { ...o, first_failure: { ...ff, blame: null } };
  return o;
}

// Google Fonts is the one outside origin (brand typefaces); no inline script or style anywhere.
export const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com", "img-src 'self' data:", "connect-src 'self'",
  "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
].join("; ");
export const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy": CSP,
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "accelerometer=(), autoplay=(), camera=(), clipboard-read=(), display-capture=(), encrypted-media=(), fullscreen=(), geolocation=(), gyroscope=(), hid=(), magnetometer=(), microphone=(), midi=(), payment=(), picture-in-picture=(), publickey-credentials-get=(), screen-wake-lock=(), serial=(), usb=(), xr-spatial-tracking=()",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "cross-origin-opener-policy": "same-origin",
};

/** One wrapper for every Worker response (API and static assets). */
export function withSecurityHeaders(res: Response): Response {
  const out = new Response(res.body, res); // asset responses are immutable; copy before editing headers
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) out.headers.set(k, v);
  return out;
}
