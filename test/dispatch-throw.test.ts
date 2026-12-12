// P7: errors that THROW (not just bad HTTP answers) must still end in a saved, readable state.
// (1) pump(): a GitHub dispatch that throws fails only that job, saved in the Store and KV, and the
//     other claimed jobs are still dispatched. (2) route(): a handler that rejects is caught by the
// JSON error boundary (500 + JSON body), never an unhandled rejection out of fetch().
// Real Worker route + real Store class on node:sqlite; only platform edges are faked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";

registerHooks({
  resolve(spec, ctx, next) {
    if (spec === "cloudflare:workers")
      return { url: "data:text/javascript,export class DurableObject{constructor(ctx,env){this.ctx=ctx;this.env=env}}", shortCircuit: true };
    if (spec.startsWith(".") && ctx.parentURL?.includes("/src/") && !/\.[cm]?[jt]s$/.test(spec)) return next(spec + ".ts", ctx);
    return next(spec, ctx);
  },
});
const { default: worker, Store, DISPATCH_THREW } = await import("../src/index.ts");
const { verdictOf } = await import("../src/validate.ts");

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

function makeWorld() {
  const db = new DatabaseSync(":memory:");
  const storage = { sql: fakeSql(db), transactionSync<T>(fn: () => T): T {
    db.exec("BEGIN");
    try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; }
  } };
  const store = new (Store as any)({ storage }, {});
  const kv = new Map<string, string>();
  const env: any = {
    ASSETS: { fetch: async () => new Response("not found", { status: 404 }) },
    RUNS: { get: async (k: string, t?: string) => (kv.has(k) ? (t === "json" ? JSON.parse(kv.get(k)!) : kv.get(k)) : null),
            put: async (k: string, v: string) => { kv.set(k, v); } },
    STORE: { idFromName: () => "global", get: () => store },
    GITHUB_TOKEN: "test-token-not-real", CALLBACK_HMAC_SECRET: "x", IP_SALT: "salt",
    RUNNER_REPO: "Tharun2075/coldstart", RUNNER_REPO_ID: "424242", WORKFLOW_FILE: "coldstart-run.yml", WORKFLOW_REF: "main",
    MAX_ACTIVE_JOBS: "4", MAX_JOBS_PER_IP_HOUR: "20", MAX_DISPATCH_PER_HOUR: "60", MAX_REPO_KB: "100000",
  };
  return { db, store, env, kv };
}

const ORIGIN = "https://coldstart.test";
const window = { start: "2026-12-11T18:30:00.000Z", end: "2026-12-13T06:30:00.000Z" };
const statusOf = (w: ReturnType<typeof makeWorld>, job: string) =>
  (w.db.prepare("SELECT status FROM runs WHERE job_id=?").get(job) as any)?.status;

test("pump: a dispatch that throws fails that job (saved) and the next claimed job is still dispatched", async () => {
  const w = makeWorld();
  const repos = ["boom", "fine"].map((name) => ({ owner: "octo", name, url: `https://github.com/octo/${name}`,
    job_id: `job${name}1`, card_url: `${ORIGIN}/c/job${name}1` }));
  w.store.createJobs({ repos, ip_hash: "ip", reserved: 2, window, batch_id: null });
  const dispatched: string[] = [];
  const saved = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/dispatches") && init?.method === "POST") {
      const job = JSON.parse(init.body).inputs.job_id;
      if (job === "jobboom1") throw new TypeError("fetch failed: network down");
      dispatched.push(job);
      return new Response(null, { status: 204 });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  try {
    const waits: Promise<unknown>[] = [];
    await worker.scheduled({} as any, w.env, { waitUntil: (p: Promise<unknown>) => waits.push(p) } as any);
    await Promise.all(waits); // rejects here if the throw escaped pump()
  } finally { globalThis.fetch = saved; }
  assert.deepEqual(dispatched, ["jobfine1"]);
  assert.equal(statusOf(w, "jobboom1"), "error", "the throwing job is resolved now, not left claimed until expiry");
  assert.notEqual(statusOf(w, "jobfine1"), "error");
  const snap = JSON.parse(w.kv.get("run:jobboom1")!);
  assert.equal(snap.status, "error");
  assert.equal(snap.error, DISPATCH_THREW);
  const v = verdictOf(snap);
  assert.equal(v.outcome, "inconclusive_runner", "our side failed: never counted against the repository");
  assert.equal(v.reason, "our runner: could not start the run");
});

test("route: a handler that rejects returns a JSON 500, not an unhandled rejection", async () => {
  const w = makeWorld();
  w.store.getJob = () => { throw new Error("store exploded"); };
  const ctx: any = { waitUntil() {}, passThroughOnException() {} };
  const res = await worker.fetch(new Request(`${ORIGIN}/api/jobs/jobabcd1`) as any, w.env, ctx);
  assert.equal(res.status, 500);
  assert.equal(res.headers.get("content-type")?.includes("application/json"), true);
  assert.deepEqual(await res.json(), { error: "Internal error" });
});
