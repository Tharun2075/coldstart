// Scores eval/runs.jsonl against eval/labels.json; writes eval/results.json and eval/RESULTS.md.
// Measured numbers only: an arm with no records is reported as "did not run".
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { EVAL, loadLabels, cleanCmd } from "./eval-lib.mjs";

const labels = loadLabels();
const all = readFileSync(join(EVAL, "runs.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const tag = existsSync(join(EVAL, "last-run.txt")) ? readFileSync(join(EVAL, "last-run.txt"), "utf8").trim() : all.at(-1)?.tag;
const runs = all.filter((r) => r.tag === tag);
const ARMS = ["rules", "prune_one_pass", "prune_coverage"];

const parts = (list) => list.flatMap((c) => String(c).split(/\s*&&\s*/)).map(cleanCmd).filter(Boolean);
const pct = (a, b) => (b ? Math.round((1000 * a) / b) / 10 : null);
const p50 = (xs) => { const s = xs.filter((x) => typeof x === "number").sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : Math.round((s[s.length / 2 - 1] + s[s.length / 2]) / 2)) : null; };
const sum = (xs) => Math.round(xs.filter((x) => typeof x === "number").reduce((a, b) => a + b, 0) * 1e6) / 1e6;

function judge(c, rec) {
  const req = parts(c.required_steps.map((s) => s.command));
  const opt = new Set(parts(c.optional_steps.map((s) => s.command)));
  const plan = rec.verdict === "plan" ? parts(rec.plan) : [];
  const found = req.filter((r) => plan.includes(r)).length;
  const core = plan.filter((p) => !opt.has(p));
  const exact = c.expected === "abstain" ? plan.length === 0 : core.length === req.length && core.every((p, i) => p === req[i]);
  return { exact, found, required: req.length, abstained: plan.length === 0, extra: core.filter((p) => !req.includes(p)) };
}

const results = { tag, model: runs.find((r) => r.model)?.model ?? null, cases: labels.cases.length, arms: {}, per_case: [] };
for (const arm of ARMS) {
  const recs = runs.filter((r) => r.arm === arm);
  if (!recs.length) { results.arms[arm] = { ran: false }; continue; }
  const r1 = new Map(recs.filter((r) => r.run === 1).map((r) => [r.case_id, r]));
  let exact = 0, found = 0, required = 0, correctAbs = 0, falseBlame = 0, overAbs = 0, errors = 0, scored = 0;
  const planCases = labels.cases.filter((c) => c.expected === "plan").length, absCases = labels.cases.length - planCases;
  for (const c of labels.cases) {
    const rec = r1.get(c.id);
    if (!rec) continue;
    scored++;
    if (rec.error && arm !== "prune_coverage") errors++;
    const j = judge(c, rec);
    if (j.exact) exact++;
    if (c.expected === "plan") { found += j.found; required += j.required; if (j.abstained) overAbs++; }
    else if (j.abstained) correctAbs++; else falseBlame++;
  }
  // Calls: one-pass = draft call; coverage = its coverage call (the draft is the one-pass call above).
  const calls = recs.filter((r) => arm !== "rules" && r.http_status);
  const miss = calls.filter((r) => r.cache_hit === false), hit = calls.filter((r) => r.cache_hit === true);
  const byRun = (n) => calls.filter((r) => r.run === n);
  results.arms[arm] = {
    ran: true, scored, exact_plans: exact, exact_rate: pct(exact, scored),
    required_step_recall: pct(found, required), recall_counts: `${found}/${required}`,
    correct_abstentions: `${correctAbs}/${absCases}`, false_readme_blame_risk: `${falseBlame}/${absCases}`,
    over_abstentions: `${overAbs}/${planCases}`, provider_errors: errors,
    calls: calls.length, cache_hits: hit.length, cache_misses: miss.length,
    calls_run1: byRun(1).length, calls_run2: byRun(2).length,
    hits_run1: byRun(1).filter((r) => r.cache_hit === true).length, hits_run2: byRun(2).filter((r) => r.cache_hit === true).length,
    p50_ms_miss: p50(miss.map((r) => r.latency_ms)), p50_ms_hit: p50(hit.map((r) => r.latency_ms)),
    p50_ms_all_calls: arm === "rules" ? p50(recs.map((r) => r.latency_ms)) : p50(calls.map((r) => r.latency_ms)),
    receipts: calls.filter((r) => r.receipt_present).length,
    cost_with_prune_usd: arm === "rules" ? 0 : sum(calls.map((r) => r.cost_with_prune_usd)),
    cost_without_prune_usd: arm === "rules" ? 0 : sum(calls.map((r) => r.cost_without_prune_usd)),
  };
}
// The coverage arm's real cost and latency include its draft call (= the one-pass call of the same run).
const one = runs.filter((r) => r.arm === "prune_one_pass" && r.http_status), cov = results.arms.prune_coverage;
if (cov?.ran) {
  cov.cost_with_prune_usd_incl_draft = sum([cov.cost_with_prune_usd, results.arms.prune_one_pass.cost_with_prune_usd]);
  const tot = (n) => runs.filter((r) => r.arm === "prune_coverage" && r.run === n).map((r) => (r.draft_latency_ms ?? 0) + (r.latency_ms ?? 0));
  cov.p50_ms_draft_plus_coverage_run1 = p50(tot(1)); cov.p50_ms_draft_plus_coverage_run2 = p50(tot(2));
}
for (const c of labels.cases) {
  const row = { id: c.id, repo: c.repo, category: c.category, expected: c.expected };
  for (const arm of ARMS) {
    const rec = runs.find((r) => r.arm === arm && r.run === 1 && r.case_id === c.id);
    if (!rec) continue;
    const j = judge(c, rec);
    row[arm] = { verdict: rec.verdict, exact: j.exact, recall: c.expected === "plan" ? `${j.found}/${j.required}` : null,
                 plan: rec.plan, ...(rec.reasons ? { reasons: rec.reasons } : {}), cache_hit: rec.cache_hit ?? null };
  }
  const r2 = runs.find((r) => r.arm === "prune_one_pass" && r.run === 2 && r.case_id === c.id);
  const r1 = runs.find((r) => r.arm === "prune_one_pass" && r.run === 1 && r.case_id === c.id);
  if (r1 && r2) row.one_pass_same_plan_run2 = JSON.stringify(r1.plan) === JSON.stringify(r2.plan);
  results.per_case.push(row);
}
writeFileSync(join(EVAL, "results.json"), JSON.stringify(results, null, 1) + "\n");

const A = results.arms, f = (v) => (v === null || v === undefined ? "n/a" : v);
const name = { rules: "Rules only", prune_one_pass: "Prune one-pass", prune_coverage: "Prune draft + coverage" };
let md = `# Extraction benchmark results\n\nRun ${tag}. Model ${results.model} through Prune (https://api.withprune.com/v1). ${labels.cases.length} labelled READMEs (12 plan, 12 abstain); labels and rule in eval/README.md. Accuracy is scored on run 1; run 2 repeats the identical request to measure Prune's cache.\n\n`;
md += `| Arm | Exact plans | Required-step recall (plan cases) | Correct abstentions | False README-blame risk | Over-abstentions | p50 latency miss | p50 latency hit | Reported cost (USD) | Receipts |\n|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|\n`;
for (const arm of ARMS) {
  const a = A[arm];
  if (!a?.ran) { md += `| ${name[arm]} | did not run | | | | | | | | |\n`; continue; }
  const cost = arm === "rules" ? "0 (no call)" : arm === "prune_coverage" ? `${a.cost_with_prune_usd} (+draft = ${a.cost_with_prune_usd_incl_draft})` : `${a.cost_with_prune_usd}`;
  md += `| ${name[arm]} | ${a.exact_plans}/${a.scored} (${a.exact_rate}%) | ${a.required_step_recall}% (${a.recall_counts}) | ${a.correct_abstentions} | ${a.false_readme_blame_risk} | ${a.over_abstentions} | ${arm === "rules" ? `${f(a.p50_ms_all_calls)} ms (local)` : `${f(a.p50_ms_miss)} ms (n=${a.cache_misses})`} | ${arm === "rules" ? "n/a" : `${f(a.p50_ms_hit)} ms (n=${a.cache_hits})`} | ${cost} | ${arm === "rules" ? "n/a" : `${a.receipts}/${a.calls}`} |\n`;
}
if (cov?.ran) md += `\nCoverage arm end to end (draft + coverage call), p50: run 1 ${cov.p50_ms_draft_plus_coverage_run1} ms, run 2 ${cov.p50_ms_draft_plus_coverage_run2} ms.\n`;
const o = A.prune_one_pass;
md += `\nCache hits: one-pass run 1 ${f(o?.hits_run1)}/${f(o?.calls_run1)}, run 2 ${f(o?.hits_run2)}/${f(o?.calls_run2)}; coverage run 1 ${f(cov?.hits_run1)}/${f(cov?.calls_run1)}, run 2 ${f(cov?.hits_run2)}/${f(cov?.calls_run2)} (a coverage call is skipped when the draft is empty). Reported cost without Prune: one-pass ${f(A.prune_one_pass?.cost_without_prune_usd)}, coverage ${f(cov?.cost_without_prune_usd)}.\n`;
md += `\n## Per case (run 1)\n\n| id | repo | category | label | rules | one-pass | + coverage | coverage reason (first) |\n|---|---|---|---|---|---|---|---|\n`;
const cell = (x) => (x ? `${x.verdict}${x.exact ? " ✓" : " ✗"}${x.recall ? ` ${x.recall}` : ""}` : "n/a");
for (const r of results.per_case)
  md += `| ${r.id} | ${r.repo} | ${r.category} | ${r.expected} | ${cell(r.rules)} | ${cell(r.prune_one_pass)} | ${cell(r.prune_coverage)} | ${String(r.prune_coverage?.reasons?.[0] ?? "").replace(/\|/g, "/").slice(0, 110)} |\n`;
md += `\n✓ = exact (plan cases: required commands in order, optional steps allowed; abstain cases: no plan). Raw calls: eval/runs.jsonl. Scores: eval/results.json.\n`;
if (existsSync(join(EVAL, "NOTES.md"))) md += "\n" + readFileSync(join(EVAL, "NOTES.md"), "utf8");
writeFileSync(join(EVAL, "RESULTS.md"), md);
console.log(md.split("\n## Per case")[0]);
