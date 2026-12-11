// ColdStart Worker: serves the static UI and the JSON API from one origin.
// No LLM calls and no repository execution happen here; the Worker only
// validates, enqueues (workflow_dispatch), verifies callbacks and serves state.
import { createRemoteJWKSet, jwtVerify } from "jose";
import { Store, TERMINAL, type Payload } from "./store";
import { JPEG_RE, parseRepoUrl, parseWindow, sanitizeSteps, str } from "./validate";

export { Store };

export interface Env {
  ASSETS: Fetcher;
  RUNS: KVNamespace;
  STORE: DurableObjectNamespace<Store>;
  GITHUB_TOKEN?: string;
  CALLBACK_HMAC_SECRET?: string;
  IP_SALT?: string;
  RUNNER_REPO: string;
  RUNNER_REPO_ID: string;
  WORKFLOW_FILE: string;
  WORKFLOW_REF: string;
  MAX_ACTIVE_JOBS: string;
  MAX_JOBS_PER_IP_HOUR: string;
  MAX_REPO_KB: string;
}

const GH_API = "https://api.github.com";
const GH_VERSION_NEW = "2026-03-10";
const GH_VERSION_OLD = "2022-11-28";
const MAX_FINAL_BYTES = 2 * 1024 * 1024;
const JWKS = createRemoteJWKSet(new URL("https://token.actions.githubusercontent.com/.well-known/jwks"));

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });

// RPC stub typed as the class (methods return plain JSON-safe data).
const store = (env: Env) => env.STORE.get(env.STORE.idFromName("global")) as unknown as Store;

function gh(env: Env, path: string, init: RequestInit = {}, version = GH_VERSION_OLD) {
  return fetch(GH_API + path, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": "coldstart-worker",
      "x-github-api-version": version,
      ...(env.GITHUB_TOKEN ? { authorization: `Bearer ${env.GITHUB_TOKEN}` } : {}),
      ...(init.headers as Record<string, string> | undefined),
    },
  });
}

async function sha256hex(s: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function newJobId() {
  const b = crypto.getRandomValues(new Uint8Array(8));
  const alphabet = "abcdefghijkmnpqrstuvwxyz23456789";
  return [...b].map((x) => alphabet[x % alphabet.length]).join("") + Date.now().toString(36).slice(-4);
}


async function kvPut(env: Env, p: Payload) {
  for (let i = 0; i < 2; i++) {
    try {
      await env.RUNS.put(`run:${p.job_id}`, JSON.stringify(p));
      return true;
    } catch (e) {
      if (i === 1) console.error("kv put failed", p.job_id, String(e));
    }
  }
  return false;
}

// ---------- POST /api/jobs ----------
async function createJob(req: Request, env: Env, origin: string) {
  let body: any;
  try { body = await req.json(); } catch { return json({ error: "Send JSON: {\"repo_url\": \"https://github.com/owner/repo\"}" }, 400); }
  const m = parseRepoUrl(body?.repo_url);
  const window = parseWindow(body?.window_start ?? undefined, body?.window_end ?? undefined);
  if (!window) return json({ error: "Window must be two UTC times like 2026-12-11T18:30Z, start before end, at most 31 days apart." }, 400);
  if (!m) return json({ error: "Use a public GitHub repository URL like https://github.com/owner/repo (no branches, paths or credentials)." }, 400);
  if (!env.GITHUB_TOKEN) return json({ error: "Server is not configured (GitHub token missing)." }, 503);

  const info = await gh(env, `/repos/${m[0]}/${m[1]}`);
  if (info.status === 404) return json({ error: "That repository was not found or is private. ColdStart runs public repositories only." }, 422);
  if (info.status === 403 || info.status === 429) return json({ error: "GitHub is rate-limiting us right now. Try again in a minute." }, 503, { "retry-after": info.headers.get("retry-after") ?? "60" });
  if (!info.ok) return json({ error: `GitHub answered ${info.status} for that repository.` }, 502);
  const repo: any = await info.json();
  if (repo.private) return json({ error: "Private repositories are not supported." }, 422);
  if (repo.size > Number(env.MAX_REPO_KB)) return json({ error: `Repository is over ${Math.round(Number(env.MAX_REPO_KB) / 1024)} MB; ColdStart skips it.` }, 422);
  const [owner, name] = String(repo.full_name).split("/");
  const repo_url = `https://github.com/${owner}/${name}`;

  const ip = req.headers.get("cf-connecting-ip") ?? "unknown";
  const ip_hash = (await sha256hex(`${env.IP_SALT ?? "coldstart"}|${ip}`)).slice(0, 32); // raw IP is never stored
  const job_id = newJobId();
  const res = await store(env).createJob({
    job_id, repo_url, owner, name, ip_hash, card_url: `${origin}/c/${job_id}`,
    max_active: Number(env.MAX_ACTIVE_JOBS), max_per_hour: Number(env.MAX_JOBS_PER_IP_HOUR), window,
  });
  if (!res.ok) {
    if (res.error === "rate_limited") return json({ error: "You have started several runs this hour. Please wait and try again." }, 429, { "retry-after": "600" });
    return json({ error: "ColdStart is running its maximum of 4 jobs right now. Try again in a few minutes." }, 503, { "retry-after": "120" });
  }
  const out = { job_id: res.job_id, status_url: `${origin}/api/jobs/${res.job_id}`, card_url: `${origin}/c/${res.job_id}` };
  if (res.duplicate) return json({ ...out, duplicate: true }, 202);

  if (!(await kvPut(env, res.payload!))) {
    await store(env).failJob(job_id, "Could not write the queued snapshot; nothing was dispatched.");
    return json({ error: "Storage is busy; nothing was started. Try again shortly." }, 503);
  }

  const d = await dispatch(env, job_id, repo_url, `${window.start}..${window.end}`);
  if (!d.ok) {
    const p = await store(env).failJob(job_id, d.error);
    if (p) await kvPut(env, p);
    return json({ ...out, error: d.error }, d.status);
  }
  if (d.run_id) await store(env).setRun(job_id, d.run_id, d.run_url!);
  return json(out, 202);
}

async function dispatch(env: Env, job_id: string, repo_url: string, window: string):
  Promise<{ ok: true; run_id?: string; run_url?: string } | { ok: false; status: number; error: string }> {
  const path = `/repos/${env.RUNNER_REPO}/actions/workflows/${env.WORKFLOW_FILE}/dispatches`;
  const payload = { ref: env.WORKFLOW_REF, inputs: { job_id, repo_url, window } };
  let r = await gh(env, path, { method: "POST", body: JSON.stringify({ ...payload, return_run_details: true }) }, GH_VERSION_NEW);
  if (r.status === 400 || r.status === 422) {
    // Older API surface: version header or return_run_details not accepted -> classic 204 dispatch.
    const t = await r.text();
    if (/version|return_run_details/i.test(t)) r = await gh(env, path, { method: "POST", body: JSON.stringify(payload) });
    else return { ok: false, status: 502, error: `Dispatch rejected (${r.status}): configuration error.` };
  }
  if (r.status === 200) {
    const b: any = await r.json().catch(() => ({}));
    const id = b.workflow_run_id ?? b.id;
    return { ok: true, run_id: id ? String(id) : undefined, run_url: b.html_url ?? b.run_url };
  }
  if (r.status === 204) return { ok: true };
  if (r.status === 403) return { ok: false, status: 502, error: "Dispatch refused (403): runner token lacks permission." };
  if (r.status === 429) return { ok: false, status: 503, error: "GitHub rate limit on dispatch; try again shortly." };
  return { ok: false, status: 502, error: `Dispatch failed (${r.status}).` };
}

/** Resolve a run by its exact run-name; never "latest run". */
async function resolveRun(env: Env, job_id: string) {
  const r = await gh(env, `/repos/${env.RUNNER_REPO}/actions/workflows/${env.WORKFLOW_FILE}/runs?event=workflow_dispatch&per_page=30`);
  if (!r.ok) return null;
  const b: any = await r.json();
  const run = (b.workflow_runs ?? []).find((x: any) => x.name === `ColdStart ${job_id}`);
  return run ? { id: String(run.id), url: run.html_url as string } : null;
}

// ---------- GET /api/jobs/:id ----------
async function getJob(env: Env, id: string) {
  const s = store(env);
  let j = await s.getJob(id);
  if (!j) return json({ error: "No such job." }, 404);
  if (j.expired) await kvPut(env, j.payload);
  if (!j.run_id && !TERMINAL.includes(j.payload.status) && Date.now() - j.created_ms > 15000) {
    const run = await resolveRun(env, id);
    if (run) { const p = await s.setRun(id, run.id, run.url); if (p) j = { ...j, payload: p }; }
  }
  return json(j.payload);
}

// ---------- GET /api/cards/:id ----------
async function getCard(env: Env, id: string) {
  const [kv, live] = await Promise.all([
    env.RUNS.get<Payload>(`run:${id}`, "json").catch(() => null),
    store(env).getJob(id),
  ]);
  if (!live && !kv) return json({ error: "No such card." }, 404);
  // Never serve a stale snapshot over newer live state.
  const best = live && (!kv || live.payload.state_version > kv.state_version) ? live.payload : kv!;
  const terminal = TERMINAL.includes(best.status);
  return json(best, 200, terminal ? { "cache-control": "public, max-age=30" } : {});
}

// ---------- callbacks ----------
async function verifyOidc(env: Env, req: Request) {
  const auth = req.headers.get("authorization") ?? "";
  if (!auth.startsWith("Bearer ")) throw new Error("missing token");
  const { payload: c } = await jwtVerify(auth.slice(7), JWKS, {
    issuer: "https://token.actions.githubusercontent.com",
    audience: ["coldstart", "coldstart-exec"],
  });
  const wf = `${env.RUNNER_REPO}/.github/workflows/${env.WORKFLOW_FILE}@refs/heads/${env.WORKFLOW_REF}`;
  if (c.repository !== env.RUNNER_REPO) throw new Error("repository mismatch");
  if (String(c.repository_id) !== env.RUNNER_REPO_ID) throw new Error("repository_id mismatch");
  if (c.workflow_ref !== wf) throw new Error("workflow_ref mismatch");
  if (c.event_name !== "workflow_dispatch") throw new Error("event mismatch");
  return c as Record<string, any>;
}

/** A callback's run must be the run recorded for the job; with none recorded, GitHub must
 *  confirm that run is our workflow's run named "ColdStart <job_id>". */
async function runBound(env: Env, id: string, recorded: string | null, run_id: string) {
  if (recorded) return recorded === run_id;
  if (!/^\d{1,20}$/.test(run_id)) return false;
  const r = await gh(env, `/repos/${env.RUNNER_REPO}/actions/runs/${run_id}`);
  const run: any = r.ok ? await r.json() : null;
  return !!run && run.name === `ColdStart ${id}` && String(run.path ?? "").endsWith(`.github/workflows/${env.WORKFLOW_FILE}`);
}

async function progress(req: Request, env: Env, id: string) {
  let claims;
  try { claims = await verifyOidc(env, req); } catch (e) { return json({ error: `unauthorized: ${(e as Error).message}` }, 401); }
  const text = await req.text();
  if (text.length > 256 * 1024) return json({ error: "too large" }, 413);
  let ev: any;
  try { ev = JSON.parse(text); } catch { return json({ error: "bad json" }, 400); }
  if (String(ev.run_id) !== String(claims.run_id) || String(ev.run_attempt) !== String(claims.run_attempt))
    return json({ error: "run_id/run_attempt do not match token" }, 401);
  if (!Number.isInteger(ev.seq) || ev.seq < 0 || ev.seq >= 1_000_000) return json({ error: "bad seq" }, 400);
  const live = await store(env).getJob(id);
  if (!live) return json({ error: "unknown job" }, 404);
  if (!(await runBound(env, id, live.run_id, String(claims.run_id))))
    return json({ error: "run is not bound to this job" }, 403);
  ev.run_url = `https://github.com/${env.RUNNER_REPO}/actions/runs/${claims.run_id}`;
  // Audience per trust level: only the trusted extract job ("coldstart") may post "running"
  // (SHA, extraction, plan); the execute job ("coldstart-exec") may post step events only.
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  const allowed = aud.includes("coldstart") ? ["running"] : aud.includes("coldstart-exec") ? ["step"] : [];
  if (!allowed.includes(ev.event)) return json({ error: `event '${ev.event}' not allowed for this token audience` }, 403);
  if (ev.event === "running") {
    // Keep only typed plan fields; the step list is rendered on a public page.
    if (!/^[0-9a-f]{40}$/.test(String(ev.source_sha))) return json({ error: "bad source_sha" }, 400);
    const x = ev.extraction ?? {};
    ev.extraction = { provider: str(x.provider, 60), model: str(x.model, 120),
      receipt_signature: str(x.receipt_signature, 600), routed_model: str(x.routed_model, 120) };
    ev.commit_date = str(ev.commit_date, 40);
    ev.checks = ev.checks ?? null; // typed by sanitizeChecks in the store
    ev.steps = sanitizeSteps(Array.isArray(ev.steps) ? ev.steps : []).map(({ title, command, cwd, kind, ready_url }) =>
      ({ title, command, cwd, kind, ready_url }));
  }
  const res: any = await store(env).progress(id, ev);
  if (res.snapshot && res.payload) await kvPut(env, res.payload);
  return json({ ok: res.code === 200, duplicate: !!res.duplicate, error: res.error }, res.code);
}

async function verifyHmac(env: Env, req: Request, raw: string) {
  if (!env.CALLBACK_HMAC_SECRET) return false;
  const ts = req.headers.get("x-coldstart-timestamp") ?? "";
  const sig = req.headers.get("x-coldstart-signature") ?? "";
  if (!/^\d{9,11}$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const m = /^v1=([0-9a-f]{64})$/.exec(sig);
  if (!m) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.CALLBACK_HMAC_SECRET),
    { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const bytes = new Uint8Array(m[1].match(/../g)!.map((h) => parseInt(h, 16)));
  // subtle.verify compares in constant time.
  return crypto.subtle.verify("HMAC", key, bytes, new TextEncoder().encode(`${ts}.${raw}`));
}

const FINAL_STATUSES = ["passed", "failed", "incomplete", "no_quickstart"];

async function final(req: Request, env: Env, id: string) {
  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > MAX_FINAL_BYTES) return json({ error: "too large" }, 413);
  const raw = await req.text();
  if (raw.length > MAX_FINAL_BYTES) return json({ error: "too large" }, 413);
  if (!(await verifyHmac(env, req, raw))) return json({ error: "bad signature" }, 401);
  let f: any;
  try { f = JSON.parse(raw); } catch { return json({ error: "bad json" }, 400); }
  if (f.job_id !== id || !FINAL_STATUSES.includes(f.status) || !f.run_id || !Array.isArray(f.steps ?? []))
    return json({ error: "invalid final body" }, 422);
  const live = await store(env).getJob(id);
  if (!live) return json({ error: "unknown job" }, 404);
  if (!(await runBound(env, id, live.run_id, String(f.run_id)))) return json({ error: "run is not bound to this job" }, 403);
  f.steps = sanitizeSteps(f.steps ?? []);
  if (f.final_screenshot && !JPEG_RE.test(f.final_screenshot)) f.final_screenshot = null;
  const res: any = await store(env).finalize(id, f);
  if (res.code === 200 && res.payload) await kvPut(env, res.payload);
  return json({ ok: res.code === 200, duplicate: !!res.duplicate, cas: res.cas, error: res.error }, res.code);
}

// ---------- health ----------
async function health(env: Env) {
  const checks: Record<string, unknown> = {};
  try { await env.RUNS.get("health:probe"); checks.kv = "ok"; } catch (e) { checks.kv = `error: ${String(e)}`; }
  try { await store(env).getJob("health-probe"); checks.store = "ok"; } catch (e) { checks.store = `error: ${String(e)}`; }
  try { const r = await env.ASSETS.fetch("https://assets.local/"); checks.assets = r.ok ? "ok" : `status ${r.status}`; } catch (e) { checks.assets = `error: ${String(e)}`; }
  checks.secrets = { GITHUB_TOKEN: !!env.GITHUB_TOKEN, CALLBACK_HMAC_SECRET: !!env.CALLBACK_HMAC_SECRET, IP_SALT: !!env.IP_SALT };
  checks.runner = { repo: env.RUNNER_REPO, workflow: env.WORKFLOW_FILE, ref: env.WORKFLOW_REF };
  const ok = checks.kv === "ok" && checks.store === "ok" && checks.assets === "ok";
  return json({ ok, bindings: checks, time: new Date().toISOString() }, ok ? 200 : 503);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;
    try {
      if (p === "/api/health" && req.method === "GET") return health(env);
      if (p === "/api/jobs" && req.method === "POST") return createJob(req, env, url.origin);
      let m = /^\/api\/jobs\/([a-z0-9-]{4,40})$/.exec(p);
      if (m && req.method === "GET") return getJob(env, m[1]);
      m = /^\/api\/cards\/([a-z0-9-]{4,40})$/.exec(p);
      if (m && req.method === "GET") return getCard(env, m[1]);
      m = /^\/api\/internal\/jobs\/([a-z0-9-]{4,40})\/(progress|final)$/.exec(p);
      if (m && req.method === "POST") return m[2] === "progress" ? progress(req, env, m[1]) : final(req, env, m[1]);
      if (/^\/(c|run)\/[a-z0-9-]{4,40}\/?$/.test(p)) return env.ASSETS.fetch(new URL("/card", url));
      if (p.startsWith("/api/")) return json({ error: "Not found" }, 404);
      return env.ASSETS.fetch(req);
    } catch (e) {
      console.error("unhandled", String(e));
      return json({ error: "Internal error" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
