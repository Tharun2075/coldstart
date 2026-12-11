// README-extraction benchmark harness (eval/README.md). Arms: rules, Prune one-pass, Prune draft +
// coverage pass; each Prune arm runs twice on identical input (cache miss vs hit).
// Usage: PRUNE_API_KEY=... node scripts/eval-extract.mjs [--check] [--only c01,c02] [--runs 2]
//          [--labels labels-holdout.json] [--out runs-holdout.jsonl] [--coverage v1,v2]
//          [--reuse-drafts <tag> --from runs.jsonl]   (coverage calls only, on the draft commands recorded under <tag>;
//          no new draft calls; steps are sent as kind "command" because records keep commands only)
// Arm names: coverage v1 = "prune_coverage", v2 = "prune_coverage_v2".
// Writes one JSON line per call to eval/runs.jsonl. Never prints or stores the key or receipt values.
import { appendFileSync, writeFileSync, readFileSync } from "node:fs";
import { join, basename } from "node:path";
import { buildChain, runChain, ruleBased, truncateReadme, onlyFromReadme, guessPort } from "../runner/extract.mjs";
import { validateSteps } from "../runner/lib.mjs";
import { coveragePass, pruneMeta } from "../runner/coverage.mjs";
import { EVAL, loadLabels, readmeAt, checkLabels, sha256 } from "./eval-lib.mjs";

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const MODEL = process.env.PRUNE_MODEL || "gemini-3.5-flash-lite";
const RUNS = Number(arg("--runs", "2"));
const GAP_MS = 4000; // at most one Prune call every 4 s
const OUT = join(EVAL, arg("--out", "runs.jsonl"));
const VERSIONS = arg("--coverage", "v1").split(",");
const REUSE = arg("--reuse-drafts", "");
const armOf = (v) => (v === "v1" ? "prune_coverage" : `prune_coverage_${v}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class BillingStop extends Error {}
let last = 0, STOP = null; // STOP: set when Prune asks for billing (runChain/coveragePass swallow errors)
const stopCheck = () => { if (STOP) throw new BillingStop(STOP); };
async function gate() { const w = last + GAP_MS - Date.now(); if (w > 0) await sleep(w); last = Date.now(); }

/** fetch wrapper: throttles, keeps the raw status/headers/body of the last call, stops on billing. */
function recorder() {
  const rec = { status: null, headers: null, body: null, ms: null };
  const f = async (url, init) => {
    await gate();
    const t = Date.now(); // latency excludes the throttle wait
    const r = await fetch(url, init);
    rec.status = r.status; rec.headers = r.headers;
    const text = await r.clone().text();
    rec.ms = Date.now() - t;
    try { rec.body = JSON.parse(text); } catch { rec.body = null; }
    // Prune's edge firewall answers some READMEs with an HTML "Blocked" page (403): a per-request block, not a key
    // problem. It is recorded as that call's error (the arm gets no plan from it) and the run goes on.
    if (r.status === 403 && /<title>\s*Blocked\s*<\/title>/i.test(text))
      throw new Error("Prune edge firewall blocked this request (HTTP 403, HTML 'Blocked' page)");
    if (r.status === 401 || r.status === 403)
      throw new Error(STOP = `Prune refused the key (HTTP ${r.status}); stopping so no arm is scored on auth failures. Body: ${text.replace(/\s+/g, " ").slice(0, 400)}`);
    if (r.status === 402 || (!r.ok && /billing|payment|upgrade|credit/i.test(text)))
      throw new Error(STOP = `Prune asked for billing (HTTP ${r.status}); stopping, zero-spend rule`);
    return r;
  };
  return { rec, f };
}

/** Retry on HTTP 429 with backoff 8/16/32/64 s. */
async function with429(fn, isLimited) {
  for (let i = 0; ; i++) {
    const out = await fn();
    if (!isLimited(out) || i >= 4) return out;
    const wait = 8000 * 2 ** i;
    console.error(`  429, retry in ${wait / 1000}s`);
    await sleep(wait);
  }
}

/** Production keeps only README-verbatim steps that pass validateSteps; server steps get a loopback URL. */
function accept(steps, readme) {
  const rejected = [];
  const kept = onlyFromReadme(steps, readme, rejected).map((s) =>
    s?.kind === "server" && !s.ready_url ? { ...s, ready_url: `http://127.0.0.1:${guessPort(readme, s.command)}/` } : s);
  const v = validateSteps(kept);
  return { steps: v.steps, rejected: [...rejected, ...v.rejected] };
}

const write = (o) => appendFileSync(OUT, JSON.stringify(o) + "\n");

/** One coverage call per prompt version on the same draft; one record each. */
async function coverageArms(env, c, readme, base, run, steps, draftMs, rerunAt) {
  const out = [];
  for (const v of VERSIONS) {
    const k = recorder();
    const cov = await with429(() => coveragePass({ ...env, COVERAGE_PROMPT: v }, c.repo, readme, steps, k.f), (o) => o.meta.status === 429);
    stopCheck();
    write({ ...base, arm: armOf(v), run, http_status: cov.meta.status, ...cov.meta, latency_ms: k.rec.ms, draft_latency_ms: draftMs,
            ...(rerunAt ? { coverage_rerun_at: rerunAt } : {}),
            plan: cov.verdict === "plan" ? steps.map((s) => s.command) : [], draft_plan: steps.map((s) => s.command),
            verdict: cov.verdict, reasons: cov.reasons, report: cov.report });
    if (rerunAt) console.log(`  run${run} coverage ${v}: ${cov.verdict} (hit=${cov.meta.cache_hit}) ${cov.reasons[0] ?? ""}`);
    out.push(cov);
  }
  return out;
}

async function main() {
  const labels = loadLabels(arg("--labels", "labels.json"));
  const problems = await checkLabels(labels);
  if (problems.length) { console.error(problems.join("\n")); process.exit(2); }
  if (process.argv.includes("--check")) { console.log(`labels OK: ${labels.cases.length} cases, every span checked`); return; }
  if (!process.env.PRUNE_API_KEY) { console.error("PRUNE_API_KEY not set"); process.exit(2); }
  const only = arg("--only", "") ? new Set(arg("--only").split(",")) : null;
  const tag = new Date().toISOString();
  const env = { PRUNE_API_KEY: process.env.PRUNE_API_KEY, PRUNE_MODEL: MODEL, PRUNE_BASE_URL: "https://api.withprune.com/v1" };
  const prior = REUSE ? readFileSync(join(EVAL, arg("--from", "runs.jsonl")), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.tag === REUSE && r.arm === "prune_coverage") : [];
  if (REUSE && !prior.length) { console.error(`no prune_coverage records under tag ${REUSE} in ${arg("--from", "runs.jsonl")}`); process.exit(2); }
  writeFileSync(join(EVAL, `last-${basename(OUT).replace(/^runs/, "run").replace(/\.jsonl$/, "")}.txt`), `${tag}\n`); // runs.jsonl -> last-run.txt

  for (const c of labels.cases) {
    if (only && !only.has(c.id)) continue;
    const readme = await readmeAt(c.repo, c.sha);
    const base = { tag, case_id: c.id, repo: c.repo, sha: c.sha, readme_sha256: sha256(readme), model: MODEL };
    const name = c.repo.split("/")[1];
    console.log(`${c.id} ${c.repo}`);

    if (REUSE) {
      for (let run = 1; run <= RUNS; run++) {
        const p = prior.find((r) => r.case_id === c.id && r.run === run);
        if (!p) continue;
        const steps = p.draft_plan.map((command) => ({ command, kind: "command" }));
        await coverageArms(env, c, readme, base, run, steps, p.draft_latency_ms, new Date().toISOString());
      }
      continue;
    }
    const t0 = Date.now();
    const rules = accept(ruleBased(readme, name), readme);
    write({ ...base, arm: "rules", run: 1, latency_ms: Date.now() - t0, plan: rules.steps.map((s) => s.command),
            verdict: rules.steps.length ? "plan" : "abstain", rejected: rules.rejected });

    const context = `Repository: ${c.repo}\n\nREADME (install/quickstart sections):\n\n${truncateReadme(readme)}`; // as extract.mjs main()
    for (let run = 1; run <= RUNS; run++) {
      // (b) one-pass draft through the production chain (Prune only).
      const d = recorder();
      const t1 = Date.now();
      const won = await with429(() => runChain(buildChain(env, context, d.f)), () => d.rec.status === 429);
      const draftMs = Date.now() - t1;
      stopCheck();
      const draft = won.name ? accept(won.r.json.steps, readme) : { steps: [], rejected: [] };
      write({ ...base, arm: "prune_one_pass", run, latency_ms: d.rec.ms, wall_ms: draftMs, http_status: d.rec.status,
              ...pruneMeta(d.rec.body, d.rec.headers), plan: draft.steps.map((s) => s.command),
              verdict: draft.steps.length ? "plan" : "abstain", rejected: draft.rejected,
              attempts: won.attempts, error: won.name ? null : (won.attempts.at(-1)?.outcome ?? "no answer") });

      // (c) coverage pass(es) on that draft; the fixed rule in coverage.mjs decides plan vs abstain.
      const covs = await coverageArms(env, c, readme, base, run, draft.steps, d.rec.ms, null);
      console.log(`  run${run}: draft ${draft.steps.length} steps (${d.rec.status}, hit=${pruneMeta(d.rec.body, d.rec.headers).cache_hit}) | ${covs.map((x) => `coverage ${x.meta.prompt_version} ${x.verdict} (hit=${x.meta.cache_hit})`).join(" | ")}`);
    }
  }
}

main().catch((e) => {
  if (e instanceof BillingStop) { console.error(`BLOCKED: ${e.message}`); process.exit(3); }
  console.error(e); process.exit(1);
});
