// ColdStart Worker: serves the static UI and the JSON API from one origin.
// No LLM calls and no repository execution happen here; the Worker only
// validates, enqueues (workflow_dispatch), verifies callbacks and serves state.
import { publicCard, publicGalleryDoc, publicRow, withSecurityHeaders } from "./public";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { Store, TERMINAL, type Payload } from "./store";
import { admit, memo } from "./batch";
import { measuredThroughput } from "./db";
import { allowedEvents, verifyHmacParts } from "./auth";
import { blameOf, fuelerExport, galleryCounts, JPEG_RE, parseRepoUrl, parseWindow, sanitizeSteps, str } from "./validate";

export { Store };

export interface Env {
  ASSETS: Fetcher;
  RUNS: KVNamespace;
  STORE: DurableObjectNamespace<Store>;
  GITHUB_TOKEN?: string;
  CALLBACK_HMAC_SECRET?: string;
  IP_SALT?: string;
  ADMIN_TOKEN?: string;
  RUNNER_REPO: string;
  RUNNER_REPO_ID: string;
  WORKFLOW_FILE: string;
  WORKFLOW_REF: string;
  MAX_ACTIVE_JOBS: string;
  MAX_JOBS_PER_IP_HOUR: string;
  MAX_DISPATCH_PER_HOUR?: string;
  MAX_JOBS_PER_TOKEN_HOUR?: string;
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

// ---------- job creation (single and batch share one path) ----------
type RepoCheck = { ok: true; owner: string; name: string; url: string } | { ok: false; url: string; error: string; status: number };

/** Public-repo check against the GitHub API (exists, public, not too big). */
async function checkRepo(env: Env, raw: unknown): Promise<RepoCheck> {
  const shown = String(raw ?? "").trim().slice(0, 200);
  const m = parseRepoUrl(raw);
  if (!m) return { ok: false, url: shown, status: 400, error: "Not a public GitHub repository URL like https://github.com/owner/repo (no branches, paths or credentials)." };
  const info = await gh(env, `/repos/${m[0]}/${m[1]}`);
  if (info.status === 404) return { ok: false, url: shown, status: 422, error: "Repository not found or private. ColdStart runs public repositories only." };
  if (info.status === 403 || info.status === 429) return { ok: false, url: shown, status: 503, error: "GitHub is rate-limiting us right now. Try again in a minute." };
  if (!info.ok) return { ok: false, url: shown, status: 502, error: `GitHub answered ${info.status} for that repository.` };
  const repo: any = await info.json();
  if (repo.private) return { ok: false, url: shown, status: 422, error: "Private repositories are not supported." };
  if (repo.size > Number(env.MAX_REPO_KB)) return { ok: false, url: shown, status: 422, error: `Repository is over ${Math.round(Number(env.MAX_REPO_KB) / 1024)} MB; ColdStart skips it.` };
  const [owner, name] = String(repo.full_name).split("/");
  return { ok: true, owner, name, url: `https://github.com/${owner}/${name}` };
}

/** Repo lookups cached 5 min per isolate (only definite answers: ok / not found / private / too big). */
const checkRepoCached = (env: Env) => memo((u) => checkRepo(env, u), 5 * 60 * 1000, (r) => r.ok || r.status === 422 || r.status === 400);

async function isAdmin(env: Env, req: Request) {
  return (await tokenKey(env, req)) !== null;
}

/** Organiser (judge) token -> its own quota key "tok:<digest>", or null when absent or wrong. */
async function tokenKey(env: Env, req: Request): Promise<string | null> {
  const t = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!env.ADMIN_TOKEN || !t) return null;
  const [a, b] = await Promise.all([sha256hex(`adm|${t}`), sha256hex(`adm|${env.ADMIN_TOKEN}`)]);
  return a === b ? `tok:${a.slice(0, 32)}` : null; // compare digests, not the secret itself
}

async function ipHash(env: Env, req: Request) {
  const ip = req.headers.get("cf-connecting-ip") ?? "unknown";
  return (await sha256hex(`${env.IP_SALT ?? "coldstart"}|${ip}`)).slice(0, 32); // raw IP is never stored
}

const RATE_MSG = (left: number) => `You have started many runs this hour${left ? ` (${left} left)` : ""}. Please wait and try again.`;

export const DISPATCH_THREW = "our runner: could not start the run";

/** Dispatch waiting jobs while fewer than MAX_ACTIVE_JOBS hold a runner. Safe to call often. */
async function pump(env: Env) {
  const claimed = await store(env).claimWaiting(Number(env.MAX_ACTIVE_JOBS), Number(env.MAX_DISPATCH_PER_HOUR || 60));
  await Promise.all(claimed.map(async (p) => {
    await kvPut(env, p);
    // A thrown dispatch (network error, bad JSON) fails only this job, saved like any other failure,
    // so it never sits claimed until expiry and the other claimed jobs still go out.
    const d = await dispatch(env, p.job_id, p.repo.url, `${p.window.start}..${p.window.end}`)
      .catch((e) => { console.error("dispatch threw", p.job_id, String(e)); return { ok: false as const, status: 502, error: DISPATCH_THREW }; });
    if (!d.ok) { const f = await store(env).failJob(p.job_id, d.error); if (f) await kvPut(env, f); }
    else if (d.run_id) await store(env).setRun(p.job_id, d.run_id, d.run_url!);
  }));
  return claimed.length;
}

// ---------- POST /api/jobs ----------
async function createJob(req: Request, env: Env, origin: string, ctx: ExecutionContext) {
  let body: any;
  try { body = await req.json(); } catch { return json({ error: "Send JSON: {\"repo_url\": \"https://github.com/owner/repo\"}" }, 400); }
  const window = parseWindow(body?.window_start ?? undefined, body?.window_end ?? undefined);
  if (!window) return json({ error: "Window must be two UTC times like 2026-12-11T18:30Z, start before end, at most 31 days apart." }, 400);
  if (!env.GITHUB_TOKEN) return json({ error: "Server is not configured (GitHub token missing)." }, 503);
  if (!parseRepoUrl(body?.repo_url)) return json({ error: "Use a public GitHub repository URL like https://github.com/owner/repo (no branches, paths or credentials)." }, 400);
  const ip_hash = await ipHash(env, req);
  const s = store(env);
  const a = await admit([String(body.repo_url)], (n) => s.reserve(ip_hash, n, Number(env.MAX_JOBS_PER_IP_HOUR)) as any,
    checkRepoCached(env));
  if (!a.ok) return json({ error: RATE_MSG(a.left) }, 429, { "retry-after": "600" });
  const c = a.results[0];
  if (!c.ok) { await s.refund(ip_hash, 1); return json({ error: c.error }, c.status); }
  const job_id = newJobId();
  const res = await s.createJobs({
    repos: [{ owner: c.owner, name: c.name, url: c.url, job_id, card_url: `${origin}/c/${job_id}` }],
    ip_hash, reserved: 1, window, batch_id: null,
  });
  const id = res.job_ids[0];
  for (const p of res.payloads) await kvPut(env, p);
  await pump(env);
  const out = { job_id: id, status_url: `${origin}/api/jobs/${id}`, card_url: `${origin}/c/${id}` };
  return json(res.duplicate[0] ? { ...out, duplicate: true } : out, 202);
}

// ---------- batches ----------
const MAX_BATCH = 10;
const LIMITS = (env: Pick<Env, "MAX_JOBS_PER_IP_HOUR" | "MAX_JOBS_PER_TOKEN_HOUR">) => ({
  visitor: { batch: MAX_BATCH, per_hour: Number(env.MAX_JOBS_PER_IP_HOUR) },
  organiser: { batch: MAX_BATCH_ORGANISER, per_hour: Number(env.MAX_JOBS_PER_TOKEN_HOUR || 40) },
});
const MAX_BATCH_ORGANISER = 40;

async function createBatch(req: Request, env: Env, origin: string) {
  let body: any;
  try { body = await req.json(); } catch { return json({ error: "Send JSON: {\"repos\": [\"https://github.com/owner/repo\", ...]}" }, 400); }
  const window = parseWindow(body?.window_start || undefined, body?.window_end || undefined);
  if (!window) return json({ error: "Window must be two UTC times like 2026-12-11T18:30Z, start before end, at most 31 days apart." }, 400);
  const list: string[] = (Array.isArray(body?.repos) ? body.repos : String(body?.repos ?? "").split(/\r?\n/))
    .map((x: unknown) => String(x ?? "").trim()).filter(Boolean);
  const uniq = [...new Set(list.map((u) => u.replace(/\/$/, "").replace(/\.git$/, "")))];
  if (!uniq.length) return json({ error: "Paste at least one public GitHub repository URL, one per line." }, 400);
  // An organiser token gets its own, higher budget (enforced in the Durable Object like a visitor's), never the 4-active cap.
  const tok = await tokenKey(env, req);
  const lim = LIMITS(env)[tok ? "organiser" : "visitor"];
  if (uniq.length > lim.batch) return json({ error: `At most ${lim.batch} repositories per batch (you pasted ${uniq.length}).` }, 400);
  if (!env.GITHUB_TOKEN) return json({ error: "Server is not configured (GitHub token missing)." }, 503);
  const ip_hash = tok ?? await ipHash(env, req);
  const s = store(env);
  // Quota first: a refused batch makes zero GitHub API calls.
  const a = await admit(uniq, (n) => s.reserve(ip_hash, n, lim.per_hour) as any, checkRepoCached(env));
  if (!a.ok) return json({ error: RATE_MSG(a.left) + " A batch counts as one run per repository." }, 429, { "retry-after": "600" });
  const checks = a.results;
  const good = checks.filter((c): c is Extract<RepoCheck, { ok: true }> => c.ok);
  const seen = new Set<string>();
  const repos = good.filter((c) => !seen.has(c.url.toLowerCase()) && seen.add(c.url.toLowerCase())).map((c) => {
    const job_id = newJobId();
    return { owner: c.owner, name: c.name, url: c.url, job_id, card_url: `${origin}/c/${job_id}` };
  });
  const rejected = checks.filter((c) => !c.ok).map((c) => ({ url: c.url, error: (c as any).error }));
  if (!repos.length) { await s.refund(ip_hash, uniq.length); return json({ error: "None of the pasted repositories can be run.", rejected }, 422); }
  const batch_id = "b" + newJobId();
  const res = await s.createJobs({ repos, ip_hash, reserved: uniq.length, window, batch_id, rejected });
  for (const p of res.payloads) await kvPut(env, p);
  await pump(env);
  return json({ batch_id, batch_url: `${origin}/b/${batch_id}`, status_url: `${origin}/api/batches/${batch_id}`,
    jobs: res.job_ids.length, rejected }, 202);
}

const summary = publicRow; // allowlisted public row (src/public.ts)

async function getBatch(env: Env, id: string, ctx: ExecutionContext) {
  const b = await store(env).getBatch(id);
  if (!b) return json({ error: "No such batch." }, 404);
  const rows = b.jobs.filter(Boolean).map((j) => summary(j!.payload, j!.ahead));
  if (rows.some((r) => r.status === "waiting")) ctx.waitUntil(pump(env));
  const done = rows.filter((r) => TERMINAL.includes(r.status));
  return json({ batch_id: b.batch_id, created_at: b.created_at, window: b.window, rejected: b.rejected, rows,
    counts: { ...galleryCounts(done), total: rows.length, finished: done.length, waiting: rows.filter((r) => r.status === "waiting").length } });
}

// ---------- gallery ----------
const GALLERY_KEY = "gallery:v1";
const GALLERY_STATUSES = ["passed", "failed", "incomplete", "no_quickstart"]; // finished real runs only
const MAX_GALLERY = 40;

/** Admin only: freeze the listed finished jobs into one KV document the landing page reads. */
async function buildGallery(req: Request, env: Env) {
  if (!(await isAdmin(env, req))) return json({ error: "Admin token required." }, 401);
  let body: any;
  try { body = await req.json(); } catch { return json({ error: "Send JSON: {\"job_ids\": [...]}" }, 400); }
  const ids: string[] = [...new Set<string>((Array.isArray(body?.job_ids) ? body.job_ids : []).map(String))]
    .filter((x: string) => /^[a-z0-9-]{4,40}$/.test(x)).slice(0, MAX_GALLERY);
  if (!ids.length) return json({ error: "No job ids." }, 400);
  const s = store(env);
  const rows: ReturnType<typeof summary>[] = [];
  const skipped: { job_id: string; status: string | null }[] = [];
  for (const id of ids) {
    const j = await s.getJob(id);
    if (j && GALLERY_STATUSES.includes(j.payload.status)) rows.push(summary(j.payload));
    else skipped.push({ job_id: id, status: j?.payload.status ?? null });
  }
  // One row per repository: keep the newest finished run.
  const byRepo = new Map<string, ReturnType<typeof summary>>();
  for (const r of rows) { const k = r.repo.toLowerCase(); const o = byRepo.get(k); if (!o || o.updated_at < r.updated_at) byRepo.set(k, r); }
  const list = [...byRepo.values()].sort((a, b) => a.repo.localeCompare(b.repo));
  const doc = { generated_at: new Date().toISOString(), counts: galleryCounts(list), rows: list };
  await env.RUNS.put(GALLERY_KEY, JSON.stringify(doc));
  return json({ ok: true, counts: doc.counts, skipped });
}

/** Public, cacheable: KV document, else the static copy shipped with the site, else empty. */
async function getGallery(env: Env, url: URL) {
  const hdr = { "cache-control": "public, max-age=60" };
  const kv = await env.RUNS.get(GALLERY_KEY).catch(() => null);
  if (kv) return json(publicGalleryDoc(JSON.parse(kv)), 200, hdr);
  const st = await env.ASSETS.fetch(new URL("/assets/gallery.json", url)).catch(() => null);
  if (st && st.ok) return json(publicGalleryDoc(await st.json().catch(() => null)), 200, hdr);
  return json({ generated_at: null, counts: galleryCounts([]), rows: [] }, 200, hdr);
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
async function getJob(env: Env, id: string, ctx: ExecutionContext) {
  const s = store(env);
  let j = await s.getJob(id);
  if (!j) return json({ error: "No such job." }, 404);
  if (j.payload.status === "waiting") { ctx.waitUntil(pump(env)); return json(publicCard(j.payload, j.ahead)); }
  if (j.expired) await kvPut(env, j.payload);
  if (!j.run_id && !TERMINAL.includes(j.payload.status) && Date.now() - j.created_ms > 15000) {
    const run = await resolveRun(env, id);
    if (run) { const p = await s.setRun(id, run.id, run.url); if (p) j = { ...j, payload: p }; }
  }
  return json(publicCard(j.payload));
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
  return json(publicCard(best), 200, terminal ? { "cache-control": "public, max-age=30" } : {});
}

// ---------- GET /api/cards/:id/fueler.json ----------
async function getFueler(env: Env, id: string, origin: string) {
  const live = await store(env).getJob(id);
  const p = live?.payload ?? await env.RUNS.get<Payload>(`run:${id}`, "json").catch(() => null);
  if (!p) return json({ error: "No such card." }, 404);
  if (!TERMINAL.includes(p.status) || p.status === "error") return json({ error: "This run has not finished yet; proof of work is ready when it ends." }, 409);
  return json(fuelerExport(p, origin), 200, { "cache-control": "public, max-age=60", "access-control-allow-origin": "*" });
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

/** Saved README plan per (repo, commit, README digest): the extract job reads it back so the same
 *  README always gives the same plan. The key is built here from the job's own repo, so a run can
 *  only read or write the plan of the repo it was started for; the first saved plan wins. */
async function planCache(req: Request, env: Env, id: string) {
  let claims;
  try { claims = await verifyOidc(env, req); } catch (e) { return json({ error: `unauthorized: ${(e as Error).message}` }, 401); }
  if (claims.aud !== "coldstart") return json({ error: "only the extract job may use the plan cache" }, 403);
  const text = await req.text();
  if (text.length > 96 * 1024) return json({ error: "too large" }, 413);
  let b: any;
  try { b = JSON.parse(text); } catch { return json({ error: "bad json" }, 400); }
  if (!/^[0-9a-f]{40}$/.test(String(b.sha)) || !/^[0-9a-f]{64}$/.test(String(b.readme_sha256)))
    return json({ error: "bad sha or readme_sha256" }, 400);
  const live = await store(env).getJob(id);
  if (!live) return json({ error: "unknown job" }, 404);
  if (!(await runBound(env, id, live.run_id, String(claims.run_id))))
    return json({ error: "run is not bound to this job" }, 403);
  const r = live.payload.repo;
  const key = `plancache:v1:${r.owner.toLowerCase()}/${r.name.toLowerCase()}@${b.sha}:${b.readme_sha256}`;
  if (b.op === "get") {
    const hit = await env.RUNS.get(key);
    return json({ entry: hit ? JSON.parse(hit) : null });
  }
  if (b.op === "put") {
    if (!b.entry || typeof b.entry !== "object") return json({ error: "bad entry" }, 400);
    if (await env.RUNS.get(key)) return json({ ok: true, kept: "existing" });
    await env.RUNS.put(key, JSON.stringify(b.entry), { expirationTtl: 180 * 86400 });
    return json({ ok: true });
  }
  return json({ error: "op must be get or put" }, 400);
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
  const allowed = allowedEvents(claims.aud);
  if (!allowed.includes(ev.event)) return json({ error: `event '${ev.event}' not allowed for this token audience` }, 403);
  if (ev.event === "running") {
    // Keep only typed plan fields; the step list is rendered on a public page.
    if (!/^[0-9a-f]{40}$/.test(String(ev.source_sha))) return json({ error: "bad source_sha" }, 400);
    const x = ev.extraction ?? {};
    ev.extraction = { provider: str(x.provider, 60), model: str(x.model, 120),
      receipt_signature: str(x.receipt_signature, 600), routed_model: str(x.routed_model, 120),
      cache_hit: typeof x.cache_hit === "boolean" ? x.cache_hit : null, gateway_provider: str(x.gateway_provider, 40),
      latency_ms: Number.isFinite(x.latency_ms) ? Math.round(x.latency_ms) : null,
      cost_usd: Number.isFinite(x.cost_usd) && x.cost_usd >= 0 ? x.cost_usd : null,
      cost_without_prune_usd: Number.isFinite(x.cost_without_prune_usd) && x.cost_without_prune_usd >= 0 ? x.cost_without_prune_usd : null,
      plan_reused_at: /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(String(x.plan_reused_at)) ? String(x.plan_reused_at) : null };
    ev.commit_date = str(ev.commit_date, 40);
    ev.checks = ev.checks ?? null; // typed by sanitizeChecks in the store
    ev.steps = sanitizeSteps(Array.isArray(ev.steps) ? ev.steps : []).map(({ title, command, cwd, kind, ready_url, file }: any) =>
      ({ title, command, cwd, kind, ready_url, ...(file ? { file } : {}) }));
  }
  const res: any = await store(env).progress(id, ev);
  if (res.snapshot && res.payload) await kvPut(env, res.payload);
  return json({ ok: res.code === 200, duplicate: !!res.duplicate, error: res.error }, res.code);
}

async function verifyHmac(env: Env, req: Request, raw: string) {
  return verifyHmacParts(env.CALLBACK_HMAC_SECRET, req.headers.get("x-coldstart-timestamp") ?? "",
    req.headers.get("x-coldstart-signature") ?? "", raw);
}

const FINAL_STATUSES = ["passed", "failed", "incomplete", "no_quickstart"];

async function final(req: Request, env: Env, id: string, ctx: ExecutionContext) {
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
  ctx.waitUntil(pump(env)); // a runner slot is free now
  return json({ ok: res.code === 200, duplicate: !!res.duplicate, cas: res.cas, error: res.error }, res.code);
}

// ---------- health ----------
/** GET /api/throughput: runs per hour measured from real run times, plus the batch limits. */
async function throughput(env: Env) {
  const m = measuredThroughput(await store(env).durations(), Number(env.MAX_ACTIVE_JOBS), Number(env.MAX_DISPATCH_PER_HOUR || 60));
  return json({ ...m, parallel: Number(env.MAX_ACTIVE_JOBS), dispatch_cap_per_hour: Number(env.MAX_DISPATCH_PER_HOUR || 60), limits: LIMITS(env) });
}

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
  async scheduled(_c: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(pump(env)); // dispatch queued batch jobs even when nobody is polling
  },
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (req.method === "HEAD") { // answer HEAD like GET, without a body (scanners and curl -I)
      const r = await route(new Request(req, { method: "GET" }), env, ctx);
      return withSecurityHeaders(new Response(null, r));
    }
    return withSecurityHeaders(await route(req, env, ctx));
  },
} satisfies ExportedHandler<Env>;

async function route(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;
    try {
      if (p === "/api/health" && req.method === "GET") return await health(env);
      if (p === "/api/jobs" && req.method === "POST") return await createJob(req, env, url.origin, ctx);
      if (p === "/api/batches" && req.method === "POST") return await createBatch(req, env, url.origin);
      if (p === "/api/throughput" && req.method === "GET") return await throughput(env);
      if (p === "/api/gallery" && req.method === "GET") return await getGallery(env, url);
      if (p === "/api/admin/gallery" && req.method === "POST") return await buildGallery(req, env);
      let m = /^\/api\/jobs\/([a-z0-9-]{4,40})$/.exec(p);
      if (m && req.method === "GET") return await getJob(env, m[1], ctx);
      m = /^\/api\/batches\/(b[a-z0-9]{4,40})$/.exec(p);
      if (m && req.method === "GET") return await getBatch(env, m[1], ctx);
      if (/^\/b\/b[a-z0-9]{4,40}\/?$/.test(p) || p === "/batch" || p === "/batch/") return await env.ASSETS.fetch(new URL("/batch", url));
      m = /^\/api\/cards\/([a-z0-9-]{4,40})\/fueler\.json$/.exec(p);
      if (m && req.method === "GET") return await getFueler(env, m[1], url.origin);
      m = /^\/api\/cards\/([a-z0-9-]{4,40})$/.exec(p);
      if (m && req.method === "GET") return await getCard(env, m[1]);
      m = /^\/api\/internal\/jobs\/([a-z0-9-]{4,40})\/plan-cache$/.exec(p);
      if (m && req.method === "POST") return await planCache(req, env, m[1]);
      m = /^\/api\/internal\/jobs\/([a-z0-9-]{4,40})\/(progress|final)$/.exec(p);
      if (m && req.method === "POST") return await (m[2] === "progress" ? progress(req, env, m[1]) : final(req, env, m[1], ctx));
      if (/^\/(c|run)\/[a-z0-9-]{4,40}\/?$/.test(p)) return await env.ASSETS.fetch(new URL("/card", url));
      if (p === "/prune" || p === "/prune/") return await env.ASSETS.fetch(new URL("/prune", url)); // Prune benchmark proof page
      if (p.startsWith("/api/")) return json({ error: "Not found" }, 404);
      return await env.ASSETS.fetch(req);
    } catch (e) {
      console.error("unhandled", String(e));
      return json({ error: "Internal error" }, 500);
    }
}
