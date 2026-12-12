// Evidence integrity: nobody but the trusted publish job can turn a card green.
// Every attack below goes through the REAL Worker route (src/index.ts) and the REAL Store Durable
// Object class (src/store.ts) on node:sqlite. Only the platform edges are faked: the Durable Object
// base class, KV, static assets, and the network (GitHub's OIDC key set is our own test key).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { SignJWT, exportJWK, importPKCS8 } from "jose";

// Workers-only import -> tiny stub; extensionless relative imports in src/ -> ".ts".
registerHooks({
  resolve(spec, ctx, next) {
    if (spec === "cloudflare:workers")
      return { url: "data:text/javascript,export class DurableObject{constructor(ctx,env){this.ctx=ctx;this.env=env}}", shortCircuit: true };
    if (spec.startsWith(".") && ctx.parentURL?.includes("/src/") && !/\.[cm]?[jt]s$/.test(spec)) return next(spec + ".ts", ctx);
    return next(spec, ctx);
  },
});
const { default: worker, Store } = await import("../src/index.ts");
const { buildFinal } = await import("../runner/publish.mjs");

// ---------- fakes for the platform edges ----------
function fakeSql(d: DatabaseSync) {
  const val = (v: any) => (v === undefined ? null : typeof v === "boolean" ? Number(v) : v);
  return {
    exec(q: string, ...a: any[]) {
      if (!a.length && q.split(";").filter((s) => s.trim()).length > 1) { d.exec(q); return { toArray: () => [], rowsWritten: 0 }; }
      const st = d.prepare(q);
      if (st.columns().length) { const rows = st.all(...a.map(val)); return { toArray: () => rows, rowsWritten: 0 }; }
      const r = st.run(...a.map(val));
      return { toArray: () => [], rowsWritten: Number(r.changes) };
    },
  };
}

const RUNNER_REPO = "Tharun2075/coldstart";
const SECRET = "integrity-test-secret-not-real";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const signKey = await importPKCS8(privateKey.export({ type: "pkcs8", format: "pem" }) as string, "RS256");
const jwk = { ...(await exportJWK(publicKey)), kid: "test", alg: "RS256", use: "sig" };

function makeWorld() {
  const db = new DatabaseSync(":memory:");
  const sql = fakeSql(db);
  const storage = { sql, transactionSync<T>(fn: () => T): T {
    db.exec("BEGIN");
    try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; }
  } };
  const store = new (Store as any)({ storage }, {});
  const kv = new Map<string, string>();
  const ghRuns = new Map<string, string>(); // run id -> run name, what GitHub's API would answer
  const env: any = {
    ASSETS: { fetch: async () => new Response("not found", { status: 404 }) },
    RUNS: { get: async (k: string, t?: string) => (kv.has(k) ? (t === "json" ? JSON.parse(kv.get(k)!) : kv.get(k)) : null),
            put: async (k: string, v: string) => { kv.set(k, v); } },
    STORE: { idFromName: () => "global", get: () => store },
    GITHUB_TOKEN: "test-token-not-real", CALLBACK_HMAC_SECRET: SECRET, IP_SALT: "salt",
    RUNNER_REPO, RUNNER_REPO_ID: "424242", WORKFLOW_FILE: "coldstart-run.yml", WORKFLOW_REF: "main",
    MAX_ACTIVE_JOBS: "4", MAX_JOBS_PER_IP_HOUR: "20", MAX_DISPATCH_PER_HOUR: "60", MAX_REPO_KB: "100000",
  };
  return { db, store, env, kv, ghRuns };
}

let world = makeWorld();
globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url === "https://token.actions.githubusercontent.com/.well-known/jwks") return Response.json({ keys: [jwk] });
  const m = /\/actions\/runs\/(\d+)$/.exec(url);
  if (m) return world.ghRuns.has(m[1])
    ? Response.json({ id: Number(m[1]), name: world.ghRuns.get(m[1]), path: ".github/workflows/coldstart-run.yml" })
    : new Response("{}", { status: 404 });
  if (url.includes("/dispatches") && init?.method === "POST") return new Response(null, { status: 204 });
  return new Response("{}", { status: 404 }); // nothing else may leave the test
}) as typeof fetch;

const ORIGIN = "https://coldstart.test";
async function call(path: string, init: RequestInit = {}) {
  const waits: Promise<unknown>[] = [];
  const ctx: any = { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException() {} };
  const res = await worker.fetch(new Request(ORIGIN + path, init) as any, world.env, ctx);
  await Promise.all(waits);
  return { status: res.status, body: await res.json().catch(() => null) as any };
}

/** A GitHub Actions OIDC token as our workflow would get it; `over` forges single claims. */
async function oidc(aud: string, run_id: string, over: Record<string, unknown> = {}) {
  return new SignJWT({ repository: RUNNER_REPO, repository_id: "424242", event_name: "workflow_dispatch",
    workflow_ref: `${RUNNER_REPO}/.github/workflows/coldstart-run.yml@refs/heads/main`, run_id, run_attempt: "1", ...over })
    .setProtectedHeader({ alg: "RS256", kid: "test" }).setIssuer("https://token.actions.githubusercontent.com")
    .setAudience(aud).setIssuedAt().setExpirationTime("5m").sign(signKey);
}

async function postProgress(job: string, token: string, ev: Record<string, unknown>) {
  return call(`/api/internal/jobs/${job}/progress`, { method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(ev) });
}

function signed(raw: string, ts = String(Math.floor(Date.now() / 1000)), secret = SECRET) {
  return { "content-type": "application/json", "x-coldstart-timestamp": ts,
    "x-coldstart-signature": `v1=${createHmac("sha256", secret).update(`${ts}.${raw}`).digest("hex")}` };
}
async function postFinal(job: string, body: Record<string, unknown>, headers?: Record<string, string>) {
  const raw = JSON.stringify(body);
  return call(`/api/internal/jobs/${job}/final`, { method: "POST", headers: headers ?? signed(raw), body: raw });
}

const SHA = "a".repeat(40);
const PLAN_STEPS = [{ title: "Install", command: "npm install", cwd: ".", kind: "command" },
  { title: "Start", command: "npm start", cwd: ".", kind: "server", ready_url: "http://localhost:3000/" }];
const goodFinal = (job: string, run_id: string, status = "failed", extra: Record<string, unknown> = {}) => ({
  job_id: job, run_id, run_attempt: "1", status, source_sha: SHA,
  steps: [{ ...PLAN_STEPS[0], status: "passed", exit_code: 0 }, { ...PLAN_STEPS[1], status: status === "passed" ? "passed" : "failed",
    exit_code: status === "passed" ? null : 1, http_status: status === "passed" ? 200 : null,
    ready_url_hit: status === "passed" ? "http://localhost:3000/" : null }],
  ...extra,
});

/** A dispatched job bound to GitHub run `run_id`, at "running" with the trusted plan (extract job). */
async function runningJob(name: string, run_id: string, window = { start: "2026-12-11T18:30:00.000Z", end: "2026-12-13T06:30:00.000Z" }) {
  const job_id = `job${name}${run_id}`.toLowerCase().slice(0, 40);
  const { store } = world;
  store.createJobs({ repos: [{ owner: "octo", name, url: `https://github.com/octo/${name}`, job_id, card_url: `${ORIGIN}/c/${job_id}` }],
    ip_hash: "ip", reserved: 1, window, batch_id: null });
  store.claimWaiting(4);
  store.setRun(job_id, run_id, `https://github.com/${RUNNER_REPO}/actions/runs/${run_id}`);
  const r = await postProgress(job_id, await oidc("coldstart", run_id),
    { event: "running", seq: 1, run_id, run_attempt: "1", source_sha: SHA, steps: PLAN_STEPS });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return job_id;
}
const card = async (job: string) => (await call(`/api/cards/${job}`)).body;

// ---------- (a) the execute identity cannot finalise ----------
test("integrity a: an execute-job OIDC token (aud coldstart-exec) cannot post the final result or the trusted plan", async () => {
  world = makeWorld();
  const job = await runningJob("alpha", "1001");
  const exec = await oidc("coldstart-exec", "1001");
  // The final endpoint takes only the publish job's HMAC signature; an OIDC bearer is not a signature.
  const raw = JSON.stringify(goodFinal(job, "1001", "passed"));
  const f = await call(`/api/internal/jobs/${job}/final`, { method: "POST",
    headers: { authorization: `Bearer ${exec}`, "content-type": "application/json" }, body: raw });
  assert.equal(f.status, 401);
  // A signature made with any key but the publish job's secret is refused too.
  assert.equal((await postFinal(job, goodFinal(job, "1001", "passed"), signed(raw, undefined, "guessed"))).status, 401);
  // On the progress endpoint the execute audience may post step events only: no "running" (SHA, plan), no "final".
  for (const event of ["running", "final", "passed"]) {
    const r = await postProgress(job, exec, { event, seq: 50, run_id: "1001", run_attempt: "1", source_sha: SHA, status: "passed", steps: [] });
    assert.equal(r.status, 403, event);
  }
  // Step events it is allowed to post can mark steps, never the job: the card stays undecided.
  assert.equal((await postProgress(job, exec, { event: "step", seq: 60, index: 1, status: "passed", run_id: "1001", run_attempt: "1",
    http_status: 200, ready_url_hit: "http://localhost:3000/" })).status, 200);
  const c = await card(job);
  assert.equal(c.status, "running");
  assert.equal(c.outcome, null);
  assert.equal(c.started_cold, null);
  assert.equal(c.steps[1].http_status, null, "a step event cannot plant the probe evidence");
  // A token for another audience, repository or event is refused before any state is read.
  for (const t of [await oidc("someone-else", "1001"), await oidc("coldstart", "1001", { repository: "evil/coldstart" }),
    await oidc("coldstart", "1001", { event_name: "push" }), await oidc("coldstart", "1001", { repository_id: "1" }),
    await oidc("coldstart", "1001", { workflow_ref: `${RUNNER_REPO}/.github/workflows/evil.yml@refs/heads/main` })])
    assert.equal((await postProgress(job, t, { event: "running", seq: 70, run_id: "1001", run_attempt: "1", source_sha: SHA, steps: [] })).status, 401);
});

// ---------- (b) forged step events for another run or SHA ----------
test("integrity b: step events and plans forged for another run id or another SHA are refused", async () => {
  world = makeWorld();
  const a = await runningJob("alpha", "1001");
  await runningJob("beta", "2002");
  // A real token of run 2002 (another job) posting into job A.
  const r1 = await postProgress(a, await oidc("coldstart-exec", "2002"), { event: "step", seq: 20, index: 0, status: "passed", run_id: "2002", run_attempt: "1" });
  assert.equal(r1.status, 403);
  // Body claims run 1001 but the token is run 2002: the body cannot pick its run.
  const r2 = await postProgress(a, await oidc("coldstart-exec", "2002"), { event: "step", seq: 21, index: 0, status: "passed", run_id: "1001", run_attempt: "1" });
  assert.equal(r2.status, 401);
  // A second "running" (even with the trusted audience) cannot swap the SHA or the plan.
  const r3 = await postProgress(a, await oidc("coldstart", "1001"), { event: "running", seq: 22, run_id: "1001", run_attempt: "1",
    source_sha: "b".repeat(40), steps: [{ title: "x", command: "true", cwd: ".", kind: "command" }] });
  assert.equal(r3.status, 409);
  // A final that names another SHA than the one recorded at "running" is refused.
  const r4 = await postFinal(a, goodFinal(a, "1001", "passed", { source_sha: "b".repeat(40) }));
  assert.equal(r4.status, 409);
  // A final for job A that names run 2002 is refused by the run binding.
  assert.equal((await postFinal(a, goodFinal(a, "2002", "passed"))).status, 403);
  // An unbound job accepts only a run GitHub confirms is ours and named for this job.
  world.store.createJobs({ repos: [{ owner: "octo", name: "gamma", url: "https://github.com/octo/gamma", job_id: "jobgamma", card_url: "x" }],
    ip_hash: "ip", reserved: 1, window: { start: "2026-12-01T00:00:00.000Z", end: "2026-12-02T00:00:00.000Z" }, batch_id: null });
  world.store.claimWaiting(4);
  world.ghRuns.set("3003", "ColdStart someone-else");
  assert.equal((await postProgress("jobgamma", await oidc("coldstart", "3003"), { event: "running", seq: 1, run_id: "3003", run_attempt: "1", source_sha: SHA, steps: [] })).status, 403);
  const c = await card(a);
  assert.equal(c.repo.sha, SHA);
  assert.equal(c.steps[0].status, "pending");
});

// ---------- (c) replay of a valid final callback ----------
test("integrity c: a replayed final is a no-op, cannot land on another job or run, and dies after 300 s", async () => {
  world = makeWorld();
  const a = await runningJob("alpha", "1001");
  const b = await runningJob("beta", "2002");
  const body = goodFinal(a, "1001", "failed");
  const raw = JSON.stringify(body);
  const h = signed(raw);
  const first = await call(`/api/internal/jobs/${a}/final`, { method: "POST", headers: h, body: raw });
  assert.equal(first.status, 200);
  const v1 = (await card(a)).state_version;
  const again = await call(`/api/internal/jobs/${a}/final`, { method: "POST", headers: h, body: raw });
  assert.equal(again.status, 200);
  assert.equal(again.body.duplicate, true);
  assert.equal((await card(a)).state_version, v1, "a replay changes nothing");
  // The same signed bytes sent to job B: the body names job A.
  assert.equal((await call(`/api/internal/jobs/${b}/final`, { method: "POST", headers: h, body: raw })).status, 422);
  // Old signature (captured more than 300 s ago) on job B with B's ids: refused before parsing.
  const old = String(Math.floor(Date.now() / 1000) - 301);
  assert.equal((await postFinal(b, goodFinal(b, "2002", "passed"), signed(JSON.stringify(goodFinal(b, "2002", "passed")), old))).status, 401);
  // A re-run attempt of the same GitHub run cannot write a second result.
  assert.equal((await postFinal(a, { ...goodFinal(a, "1001", "passed"), run_attempt: "2" })).status, 409);
  assert.equal((await card(a)).status, "failed");
  assert.equal((await card(b)).status, "running");
});

// ---------- (d) publish after cancel or timeout ----------
test("integrity d: a final that arrives after the run timed out or was cancelled cannot revive the card", async () => {
  world = makeWorld();
  const a = await runningJob("alpha", "1001");
  // The 28-minute run timer has run out (dispatch time moved 29 minutes back).
  world.db.prepare(`UPDATE runs SET created_ms=? WHERE job_id=?`).run(Date.now() - 29 * 60 * 1000, a);
  const late = await postFinal(a, goodFinal(a, "1001", "passed"));
  assert.equal(late.status, 409);
  const c = await card(a);
  assert.equal(c.status, "incomplete");
  assert.equal(c.started_cold, "unknown");
  // Same check inside the Store write itself (no read in between): the timeout is applied in the transaction.
  const b = await runningJob("beta", "2002");
  world.db.prepare(`UPDATE runs SET created_ms=? WHERE job_id=?`).run(Date.now() - 29 * 60 * 1000, b);
  assert.equal(world.store.finalize(b, goodFinal(b, "2002", "passed")).code, 409);
  assert.equal(world.store.progress(b, { event: "step", seq: 90, index: 0, status: "passed", run_id: "2002", run_attempt: "1" }).code, 409);
  // A cancelled dispatch (job set to error) cannot be finalised either.
  const g = await runningJob("gamma", "3003");
  world.store.failJob(g, "cancelled");
  assert.equal((await postFinal(g, goodFinal(g, "3003", "passed"))).status, 409);
  assert.equal((await card(g)).status, "error");
});

// ---------- (e) execute output claiming results ----------
test("integrity e: the publish recompute ignores the execute job's self-claims (status, ids, extra steps, unprobed 'started')", () => {
  const plan = { job_id: "jobx", sha: SHA, name: "x", steps: PLAN_STEPS };
  // Execute result tries to overwrite every identity and verdict field.
  const evil = { job_id: "other", sha: "b".repeat(40), status: "passed", source_sha: "b".repeat(40), run_id: "9",
    first_failure: null, extraction: { provider: "forged" }, checks: { commits: { total: 1 } },
    steps: [{ status: "failed", exit_code: 1, log_tail: "server answered HTTP 200 at http://127.0.0.1:3000/" },
      { status: "passed", http_status: 200, ready_url_hit: "http://localhost:3000/" },
      { status: "passed" }, { status: "passed" }] };
  const f = buildFinal(plan, evil, {});
  assert.equal(f.status, "failed", "verdict comes from the step evidence, not result.status");
  assert.equal(f.source_sha, SHA);
  assert.equal(f.job_id === "other", false);
  assert.equal(f.steps.length, 2, "extra steps are dropped");
  assert.equal(f.steps[0].command, "npm install", "commands come from the trusted plan");
  assert.equal(f.extraction.provider, null);
  assert.equal(f.checks, null);
  // A server step marked passed with no probe answer is not counted as started.
  const noProbe = buildFinal(plan, { steps: [{ status: "passed", exit_code: 0 }, { status: "passed", log_tail: "server answered HTTP 200" }] }, {});
  assert.notEqual(noProbe.status, "passed");
  assert.equal(noProbe.steps[1].status, "not_run");
  // A probe claim for an address the plan never named (not a loopback variant of the ready URL) is not counted.
  const elsewhere = buildFinal(plan, { steps: [{ status: "passed", exit_code: 0 },
    { status: "passed", http_status: 200, ready_url_hit: "https://example.com/" }] }, {});
  assert.notEqual(elsewhere.status, "passed");
  // The honest shape still passes.
  const honest = buildFinal(plan, { steps: [{ status: "passed", exit_code: 0 },
    { status: "passed", http_status: 200, ready_url_hit: "http://127.0.0.1:3000/" }] }, {});
  assert.equal(honest.status, "passed");
  assert.equal(honest.steps[1].http_status, 200);
});

test("integrity e2: the workflow keeps the result file out of reach of repository code", async () => {
  const { readFileSync } = await import("node:fs");
  const wf = readFileSync(new URL("../.github/workflows/coldstart-run.yml", import.meta.url), "utf8");
  const exec = wf.slice(wf.indexOf("  execute:"), wf.indexOf("  publish:"));
  const pub = wf.slice(wf.indexOf("  publish:"));
  assert.match(exec, /chmod 700 "\$RUNNER_TEMP\/cs-result"/, "result folder is private to the runner user");
  assert.match(exec, /sudo chmod 700 \/home\/runner/);
  assert.doesNotMatch(exec, /secrets\./, "no secret in the job that runs repository code");
  assert.match(pub, /CALLBACK_HMAC_SECRET/, "only the publish job holds the signing secret");
  assert.doesNotMatch(pub, /id-token: write/);
  const { readFileSync: r } = await import("node:fs");
  const ex = r(new URL("../runner/execute.mjs", import.meta.url), "utf8");
  assert.match(ex, /"-u", "coldstart"/, "repository commands run as the unprivileged user");
  assert.match(ex, /"\/usr\/bin\/env", "-i"/, "with a cleared environment");
});

// ---------- (f) verdict upgrade after the final result ----------
test("integrity f: after the final result nothing can upgrade the verdict (second final, step events, stale writer)", async () => {
  world = makeWorld();
  const a = await runningJob("alpha", "1001");
  assert.equal((await postFinal(a, goodFinal(a, "1001", "failed"))).status, 200);
  const before = await card(a);
  // A second, different signed final from the same run: treated as the duplicate it is, nothing changes.
  const up = await postFinal(a, goodFinal(a, "1001", "passed"));
  assert.equal(up.body.duplicate, true);
  // Late step events or a late "running" from that run: refused.
  assert.equal((await postProgress(a, await oidc("coldstart-exec", "1001"), { event: "step", seq: 99, index: 1, status: "passed", run_id: "1001", run_attempt: "1" })).status, 409);
  assert.equal((await postProgress(a, await oidc("coldstart", "1001"), { event: "running", seq: 100, run_id: "1001", run_attempt: "1", source_sha: SHA, steps: PLAN_STEPS })).status, 409);
  const after = await card(a);
  assert.equal(after.status, "failed");
  assert.equal(after.state_version, before.state_version);
  // Stale writer: two later runs of the same repo@sha both start from card version 1; the first to finish
  // wins the canonical card compare-and-set, the slower one loses and is flagged for a human.
  const b = await runningJob("alpha", "2002", { start: "2026-12-01T00:00:00.000Z", end: "2026-12-02T00:00:00.000Z" });
  const c = await runningJob("alpha", "3003", { start: "2026-11-01T00:00:00.000Z", end: "2026-11-02T00:00:00.000Z" });
  assert.equal((await postFinal(b, goodFinal(b, "2002", "failed"))).body.cas, "won");
  assert.equal((await postFinal(c, goodFinal(c, "3003", "passed"))).body.cas, "conflict");
  assert.equal((await card(c)).needs_review, true);
  const canon: any = world.db.prepare(`SELECT job_id, version, needs_review FROM cards WHERE card_key='octo/alpha@${SHA}'`).get();
  assert.equal(canon.job_id, b, "the stale writer did not replace the card");
  assert.equal(canon.version, 2);
  assert.equal(canon.needs_review, 1);
});
