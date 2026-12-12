// Job 3 (trusted): read the plan and the (untrusted) execute result as DATA only,
// recompute the verdict, and send one HMAC-signed final callback. If the execute
// job produced nothing, synthesise an honest "incomplete" result.
import { createHash, createHmac } from "node:crypto";
import { decideBlame } from "./blame.mjs";
import { buildBrief } from "./brief.mjs";
import { SHIELD_REASON } from "./extract.mjs";
import { fileMeta, matchesReadme } from "./materialize.mjs";
import { API, JOB_ID, RUN_ATTEMPT, RUN_ID, LOG_TAIL, log, readJson, tail } from "./lib.mjs";
import { MAX_ARTIFACT, label, useContainer, validateContainer } from "./container.mjs";
import { readFileSync, statSync } from "node:fs";

/** P14: read a JSON artifact only when its sha256 equals the digest the producing job put in its job output
 *  (`want`). Job outputs cannot be changed by a later job, so an artifact replaced afterwards (for example by
 *  code holding the Actions runtime token) is ignored. want undefined = not run by the workflow (local use). */
export function pinnedJson(path, want) {
  if (want === undefined) return readJson(path, null);
  if (!/^[0-9a-f]{64}$/.test(String(want))) return null;
  try {
    const buf = readFileSync(path);
    return createHash("sha256").update(buf).digest("hex") === want ? JSON.parse(buf.toString("utf8")) : null;
  } catch { return null; }
}

const [planPath, resultPath, containerPath] = process.argv.slice(2);
const plan = pinnedJson(planPath, process.env.PLAN_SHA256);
const result = pinnedJson(resultPath, process.env.RESULT_SHA256);
const JPEG = /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/;
const STATUSES = ["passed", "failed", "timed_out", "not_run", "running", "interrupted"];
const MAX_BODY = 1.9 * 1024 * 1024;

const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]"];
/** The probe answered for this step: integer HTTP code and the URL hit is the planned path on loopback, on the planned
 *  port or the port the server's own log named (execute.mjs readySignal); the probe never leaves loopback. */
export function probed(p, r) {
  if (!Number.isInteger(r?.http_status) || r.http_status < 100 || r.http_status > 599 || typeof r?.ready_url_hit !== "string") return false;
  try {
    const want = new URL(p.ready_url), hit = new URL(r.ready_url_hit);
    return hit.protocol === want.protocol && /^\d{2,5}$/.test(hit.port || want.port) && hit.pathname === want.pathname && LOOPBACK_HOSTS.includes(hit.hostname);
  } catch { return false; }
}

/** A failed server step that the probe saw answering HTTP 5xx on the planned loopback URL (kept so the card can say so). */
export const serverError = (p, r, status) => status === "failed" && probed(p, r) && r.http_status >= 500;

/** readmeBuf: the README bytes GitHub serves at plan.sha (fetched here); a materialize step whose recorded byte range
 *  no longer hashes to its sha256 is not counted as passed. null = could not fetch, the extract job's check stands. */
export function buildFinal(plan, result, env = {}, readmeBuf = null, container = null) {
  const planned = plan?.steps ?? [];
  const got = Array.isArray(result?.steps) ? result.steps : [];
  const steps = planned.map((p, i) => {
    const r = got[i] ?? {};
    let status = STATUSES.includes(r.status) ? r.status : "not_run";
    if (status === "running") status = "interrupted";
    // A server step counts as passed only with the probe's own record: an HTTP code and a loopback
    // variant of the planned ready URL. A bare "passed" (or a log line saying so) is a self-claim.
    if (p.kind === "server" && status === "passed" && !probed(p, r)) status = "not_run";
    const file = fileMeta(p);
    let log_tail = typeof r.log_tail === "string" ? tail(r.log_tail, LOG_TAIL) : "";
    if (file && readmeBuf && !matchesReadme(p, readmeBuf)) {
      if (status === "passed") status = "failed";
      log_tail = `${log_tail}\nrefused by publish: README lines ${file.lines.join("–")} no longer hash to ${file.sha256.slice(0, 12)}`.trim();
    }
    return {
      index: i, title: p.title, command: p.command, cwd: p.cwd, kind: p.kind, ready_url: p.ready_url ?? null,
      ...(p.setup === true ? { setup: true } : {}),
      ...(p.inferred === true ? { inferred: true } : {}),
      status,
      exit_code: Number.isInteger(r.exit_code) ? r.exit_code : null,
      duration_ms: Number.isInteger(r.duration_ms) ? r.duration_ms : null,
      log_tail,
      ...(file ? { file } : {}),
      screenshot: typeof r.screenshot === "string" && JPEG.test(r.screenshot) ? r.screenshot : null,
      suggestion: typeof r.suggestion === "string" ? r.suggestion.slice(0, 300) : null,
      ran_in: typeof r.ran_in === "string" && /^[~/][\w./@+-]*$/.test(r.ran_in) ? r.ran_in.slice(0, 200) : null,
      http_status: p.kind === "server" && (status === "passed" || serverError(p, r, status)) && Number.isInteger(r.http_status) ? r.http_status : null,
      ready_url_hit: p.kind === "server" && (status === "passed" || serverError(p, r, status)) && typeof r.ready_url_hit === "string" ? r.ready_url_hit.slice(0, 200) : null,
      // P18: the second probe and the streamed compile-error latch (execute.mjs confirmServer).
      ...(p.kind === "server" && typeof r.still_up === "boolean" ? { still_up: r.still_up } : {}),
      ...(p.kind === "server" && Number.isInteger(r.recheck_status) ? { recheck_status: r.recheck_status } : {}),
      ...(typeof r.compile_error === "string" ? { compile_error: r.compile_error.slice(0, 200) } : {}),
      ...(typeof r.probe_note === "string" && r.probe_note ? { probe_note: r.probe_note.slice(0, 200) } : {}),
      // P18 fix 3: the README attempt and our retry, kept apart; fixed_by marks a step that passed only after our fix.
      ...(Array.isArray(r.attempts) ? { attempts: r.attempts.slice(0, 2).map((a) => ({ command: String(a?.command ?? "").slice(0, 300),
        exit_code: Number.isInteger(a?.exit_code) ? a.exit_code : null, status: ["passed", "failed", "timed_out"].includes(a?.status) ? a.status : "failed",
        fix: typeof a?.fix === "string" ? a.fix.slice(0, 200) : null })) } : {}),
      ...(status === "passed" && typeof r.fixed_by === "string" ? { fixed_by: r.fixed_by.slice(0, 200) } : {}),
    };
  });
  let status, error = null;
  if (!plan) { status = "incomplete"; error = `Extraction job did not finish (${env.EXTRACT_RESULT || "unknown"}).`; }
  else if (plan.shield_block) { status = "incomplete"; error = SHIELD_REASON; } // grey: never README blame, never "no quickstart"
  else if (plan.error) { status = plan.error.includes("README") ? "no_quickstart" : "incomplete"; error = plan.error; }
  else if (!planned.length && SAFETY_REFUSED.test(String(plan.inferred?.reason ?? ""))) { status = "incomplete"; error = `not verified: ${String(plan.inferred.reason).slice(0, 200)}`; } // grey: our safety refusal is not "no quickstart"
  else if (!planned.length) { status = "no_quickstart"; error = plan.inferred?.reason
    ? `no_quickstart: standard start also failed (${String(plan.inferred.reason).slice(0, 200)})`
    : "No run steps found: our reader found no runnable commands in the README (not proof that it has none)."; }
  else if (!result) { status = "incomplete"; error = `Execute job produced no result (${env.EXECUTE_RESULT || "unknown"}).`; }
  else if (steps.some((s) => s.status === "failed" || s.status === "timed_out")) status = "failed";
  else if (steps.every((s) => s.status === "passed")) status = "passed";
  else { status = "incomplete"; error = typeof result.error === "string" ? result.error.slice(0, 2000) : "Not every step ran."; }
  if (status === "incomplete" && !error && typeof result?.error === "string") error = result.error.slice(0, 2000);

  const ff = steps.find((s) => s.status === "failed" || s.status === "timed_out");
  const first_failure = ff ? { index: ff.index, title: ff.title, command: ff.command, exit_code: ff.exit_code,
    status: ff.status, log: tail(ff.log_tail, 4000), suggestion: ff.suggestion,
    ...decideBlame(ff, { prereqs: plan?.prereqs ?? "", repoName: plan?.name ?? "",
      createHints: Array.isArray(plan?.create_hints) ? plan.create_hints : [],
      evidence: plan?.evidence && typeof plan.evidence === "object" ? plan.evidence : undefined,
      ran: steps.filter((s) => s.index <= ff.index).map((s) => s.command),
      wrote: steps.filter((s) => s.file && s.status === "passed").map((s) => s.file.path.split("/").pop()) }),
    blame_note: typeof plan?.prereq_hint === "string" && plan.prereq_hint ? plan.prereq_hint.slice(0, 300) : null,
    ...absentCdBlame(ff, plan?.absent_cd),
    // P12: a step we inferred from the project's files is never a README step: no README or tool blame.
    ...(plan?.inferred || ff.inferred ? { blame: null, evidence: [], reason: `standard start failed at: ${String(ff.command).split("\n").pop().slice(0, 160)}` } : {}) } : null;
  const machine = typeof result?.machine === "string" ? result.machine.slice(0, 300) : null;
  const finalShot = typeof result?.final_screenshot === "string" && JPEG.test(result.final_screenshot) ? result.final_screenshot : null;
  const body = {
    job_id: JOB_ID || plan?.job_id, run_id: String(RUN_ID), run_attempt: String(RUN_ATTEMPT),
    run_url: `https://github.com/${process.env.GITHUB_REPOSITORY || "Tharun2075/coldstart"}/actions/runs/${RUN_ID}`,
    status, source_sha: plan?.sha ?? null, commit_date: plan?.commit_date ?? null, checks: plan?.checks ?? null,
    extraction: plan ? { provider: plan.extraction?.provider ?? null, model: plan.extraction?.model ?? null,
      receipt_signature: plan.extraction?.receipt_signature ?? null, routed_model: plan.extraction?.routed_model ?? null,
      cache_hit: typeof plan.extraction?.cache_hit === "boolean" ? plan.extraction.cache_hit : null,
      gateway_provider: typeof plan.extraction?.gateway_provider === "string" ? plan.extraction.gateway_provider.slice(0, 40) : null,
      latency_ms: Number.isFinite(plan.extraction?.latency_ms) ? Math.round(plan.extraction.latency_ms) : null,
      cost_usd: Number.isFinite(plan.extraction?.cost_usd) ? plan.extraction.cost_usd : null,
      cost_without_prune_usd: Number.isFinite(plan.extraction?.cost_without_prune_usd) ? plan.extraction.cost_without_prune_usd : null,
      plan_reused_at: typeof plan.extraction?.plan_reused_at === "string" ? plan.extraction.plan_reused_at.slice(0, 40) : null,
      attempts: plan.extraction?.attempts ?? [], rejected: (plan.rejected ?? []).slice(0, 12), readme_url: plan.readme_url ?? null } : null,
    coverage: plan?.coverage && typeof plan.coverage === "object" ? plan.coverage : null,
    secrets_needed: Array.isArray(plan?.secrets_needed) ? plan.secrets_needed.filter((n) => typeof n === "string").map((n) => n.slice(0, 64)).slice(0, 12) : null,
    services: Array.isArray(plan?.services) ? plan.services.filter((n) => typeof n === "string").slice(0, 6) : null,
    inferred: plan?.inferred && typeof plan.inferred.from === "string" ? { from: plan.inferred.from.slice(0, 200), note: String(plan.inferred.note ?? "").slice(0, 300),
      ...(typeof plan.inferred.reason === "string" ? { reason: plan.inferred.reason.slice(0, 200) } : {}) } : null,
    runner_notes: [...new Set([...(Array.isArray(result?.adaptations) ? result.adaptations : []), ...(Array.isArray(plan?.runner_notes) ? plan.runner_notes : [])])].filter((n) => typeof n === "string").slice(0, 6),
    steps, first_failure, final_screenshot: finalShot, error, machine,
  };
  if (container && useContainer(plan) && status !== "passed") applyContainer(body, container, planned.length);
  // P14 judge brief: repo-file facts from extract plus what this run did; the worker shows it on grey cards only.
  try { body.judge_brief = plan ? buildBrief(plan, result, steps, body.status) : null; } catch { body.judge_brief = null; }
  // Size budget: drop per-step screenshots first (the final one stays), then the final one.
  if (JSON.stringify(body).length > MAX_BODY) for (const s of body.steps) if (s.screenshot !== body.final_screenshot) s.screenshot = null;
  if (JSON.stringify(body).length > MAX_BODY) { for (const s of body.steps) s.screenshot = null; body.final_screenshot = null; }
  return body;
}

/** P14: fold the container job's VALIDATED artifact (validateContainer) into the card. Only a real HTTP answer
 *  below 400 on a loopback port counts as started; the card then shows one synthetic server step, which the
 *  worker judges as `started_inferred` (src/validate.ts inferredVerdict) with inferred.from = the file. */
export function applyContainer(body, c, plannedCount) {
  const what = label(c.source);
  // P18 0c: "started" is the container job's own claim; only the recorded answer counts (2xx/3xx on a real port).
  if (Number.isInteger(c.http_status) && c.http_status >= 200 && c.http_status < 400 && Number.isInteger(c.host_port) && c.host_port > 0) {
    const url = `http://127.0.0.1:${c.host_port}/`;
    body.status = "passed"; body.error = null; body.first_failure = null; body.final_screenshot = null;
    body.steps = [{ index: 0, title: `Start it from ${what}`, kind: "server", inferred: true, cwd: ".",
      command: c.source === "compose" ? `docker compose -f ${c.file} up --build` : `docker build -f ${c.file} . && docker run`,
      status: "passed", exit_code: null, duration_ms: null, log_tail: c.first_bytes, screenshot: null, suggestion: null,
      ran_in: null, ready_url: url, http_status: c.http_status, ready_url_hit: url }];
    body.inferred = { from: c.file, note: `README gives no run steps; we tried the standard way from ${c.file}` };
    body.runner_notes = [`started from ${what}`, ...body.runner_notes.filter((n) => n !== `started from ${what}`)].slice(0, 6);
    return body;
  }
  const why = (c.http_status ? `answered HTTP ${c.http_status}` : c.reason || "no answer").slice(0, 200);
  body.runner_notes = [...body.runner_notes, `${what} did not start: ${why}`.slice(0, 300)].slice(0, 6);
  if (!plannedCount && body.status === "no_quickstart" && !body.inferred && SAFETY_REFUSED.test(why)) {
    body.status = "incomplete"; body.error = `not verified: ${why}`;
    body.inferred = { from: c.file, note: `README gives no run steps; the standard start was not run`, reason: why };
  } else if (!plannedCount && body.status === "no_quickstart" && !body.inferred) {
    body.inferred = { from: c.file, note: `README gives no run steps; we tried the standard way from ${c.file}`, reason: why };
    body.error = `no_quickstart: standard start also failed (${why})`;
  }
  return body;
}

const SAFETY_REFUSED = /not run for safety/;

/** The container artifact as text, only if small and (P15) its sha256 equals the container job's output `want`
 *  (undefined = local use, no pin); validateContainer does the rest. Empty or wrong pin = no artifact. */
export function containerArtifact(path, plan, want) {
  try {
    if (!path || statSync(path).size > MAX_ARTIFACT) return null;
    const buf = readFileSync(path);
    if (want !== undefined && (!/^[0-9a-f]{64}$/.test(String(want)) || createHash("sha256").update(buf).digest("hex") !== want)) return null;
    return validateContainer(buf.toString("utf8"), plan);
  } catch { return null; }
}

/** W3 run manifest: sha256 of the README GitHub serves at the extracted SHA (the same API and ref the
 *  extract job read). Trusted job, no repo code involved. Any failure leaves the digest out (null). */
export async function readmeDigest(plan, f = fetch, token = process.env.GITHUB_TOKEN) {
  const b = await readmeBytes(plan, f, token);
  return b ? createHash("sha256").update(b).digest("hex") : null;
}

/** The README bytes GitHub serves at plan.sha, or null. */
export async function readmeBytes(plan, f = fetch, token = process.env.GITHUB_TOKEN) {
  if (!plan?.owner || !plan?.name || !/^[0-9a-f]{40}$/.test(plan?.sha || "")) return null;
  try {
    const r = await f(`https://api.github.com/repos/${plan.owner}/${plan.name}/readme?ref=${plan.sha}`, {
      headers: { accept: "application/vnd.github.raw+json", "user-agent": "coldstart", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      signal: AbortSignal.timeout(15000) });
    if (!r.ok) return null;
    return Buffer.from(await r.arrayBuffer());
  } catch { return null; }
}

async function send(body) {
  const raw = JSON.stringify(body);
  for (const wait of [0, 2, 5, 10]) {
    if (wait) await new Promise((r) => setTimeout(r, wait * 1000));
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = createHmac("sha256", process.env.CALLBACK_HMAC_SECRET).update(`${ts}.${raw}`).digest("hex");
    try {
      const r = await fetch(`${API}/api/internal/jobs/${body.job_id}/final`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-coldstart-timestamp": ts, "x-coldstart-signature": `v1=${sig}` },
        body: raw, signal: AbortSignal.timeout(20000),
      });
      const t = await r.text();
      log(`final -> ${r.status} ${t.slice(0, 200)}`);
      if (r.ok || (r.status >= 400 && r.status < 500 && r.status !== 429)) return r.ok;
    } catch (e) { log("final send failed:", e.message); }
  }
  return false;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const readmeBuf = await readmeBytes(plan);
  const container = containerArtifact(containerPath, plan, process.env.CONTAINER_SHA256);
  if (container) log(`container ${container.source} ${container.file}: ${container.started ? `HTTP ${container.http_status}` : "did not start"}`);
  const body = buildFinal(plan, result, process.env, readmeBuf, container);
  body.readme_sha256 = readmeBuf ? createHash("sha256").update(readmeBuf).digest("hex") : null;
  log(`readme sha256 ${body.readme_sha256 ?? "not available"}`);
  log(`verdict ${body.status}; steps ${body.steps.map((s) => s.status).join(",")}`);
  if (!(await send(body))) process.exit(1);
}

/** P11: the failing step opens with a README `cd X` whose folder is absent from the repo tree at this commit
 *  (git tree API, read at extraction) and the shell said so. That is the README's own fault, proven: the card
 *  quotes the README line. Anything else (a folder an earlier step should have made, another error) keeps the
 *  normal blame. */
export function absentCdBlame(ff, absent) {
  if (!ff || ff.status !== "failed" || !Array.isArray(absent) || !absent.length) return {};
  const first = String(ff.command ?? "").split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  const m = /^cd\s+([^\s;&|]+)/.exec(first);
  const hit = m && absent.find((a) => a && a.dir === m[1] && typeof a.quote === "string");
  if (!hit || !/no such file or directory|can't cd|cannot cd|not a directory/i.test(String(ff.log_tail ?? ""))) return {};
  return { blame: "readme", absent_at_commit: true, evidence: [{ text: hit.quote.slice(0, 200) }],
    reason: `The README says '${hit.quote.slice(0, 80)}', but the folder '${hit.dir}' does not exist in the repository at this commit.` };
}
