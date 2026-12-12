// Coverage on the card: an incomplete coverage verdict is never README blame; the public field is an allowlist.
import { test } from "node:test";
import assert from "node:assert/strict";
import { sanitizeCoverage, verdictOf } from "../src/validate.ts";
import { publicCard } from "../src/public.ts";

const failed = (blame: string, coverage: any, repo = { owner: "Tharun2075", name: "coldstart-fixture-broken" }) => ({
  status: "failed", repo, coverage,
  steps: [{ index: 0, command: "npm i", status: "failed", exit_code: 1 }],
  first_failure: { index: 0, command: "npm i", exit_code: 1, status: "failed", blame, reason: "README never installs x" },
});
const INCOMPLETE = { verdict: "incomplete", reasons: ["omitted prerequisite: MongoDB", "cannot execute (database): yarn dev"], latency_ms: 2800 };

test("incomplete coverage turns README blame and missing-tool blame into not_verified with the coverage reasons", () => {
  for (const b of ["readme", "prerequisite"]) {
    const v = verdictOf(failed(b, INCOMPLETE, { owner: "someone", name: "app" }));
    assert.equal(v.outcome, "not_verified");
    assert.equal(v.started_cold, "unknown");
    assert.match(String(v.reason), /needs a database \/ secret keys the README lists; a judge would need them too \(omitted prerequisite: MongoDB; cannot execute \(database\): yarn dev\)/);
  }
});

test("complete or skipped coverage keeps today's rules (fixture README verdict stays)", () => {
  assert.equal(verdictOf(failed("readme", { verdict: "complete", reasons: [] })).outcome, "readme_problem");
  assert.equal(verdictOf(failed("readme", { verdict: "skipped", reasons: ["coverage check skipped: x"] })).outcome, "readme_problem");
  assert.equal(verdictOf(failed("readme", null)).outcome, "readme_problem");
  assert.equal(verdictOf(failed("prerequisite", { verdict: "complete", reasons: [] })).outcome, "needs_tool");
});

test("a passing run is not overruled by coverage: the evidence stands", () => {
  const p = { status: "passed", coverage: INCOMPLETE, steps: [{ index: 0, command: "node cli.js", status: "passed", kind: "command" }] };
  // main's rule decides started vs smoke_passed (HTTP probe); coverage must not change that outcome.
  assert.equal(verdictOf(p).outcome, verdictOf({ ...p, coverage: null }).outcome);
  assert.notEqual(verdictOf(p).outcome, "not_verified");
});

test("sanitizeCoverage keeps typed fields only; unknown verdicts and receipt values are dropped", () => {
  assert.equal(sanitizeCoverage({ verdict: "approved" }), null);
  assert.equal(sanitizeCoverage(null), null);
  const c: any = sanitizeCoverage({ verdict: "complete", reasons: ["a", 5, "x".repeat(500)], latency_ms: 1234.6, cache_hit: "yes",
    receipt_present: "true", receipt_signature: "secret-sig", cost_usd: -1, model: "m", extra: 1 });
  assert.deepEqual(Object.keys(c).sort(), ["cache_hit", "cost_usd", "latency_ms", "model", "prompt_version", "reasons", "receipt_present", "verdict"]);
  assert.equal(c.reasons.length, 2);
  assert.equal(c.reasons[1].length, 240);
  assert.equal(c.latency_ms, 1235);
  assert.equal(c.cache_hit, null);
  assert.equal(c.receipt_present, false);
  assert.equal(c.cost_usd, null);
});

test("public card carries coverage and the reported extraction cost", () => {
  const c: any = publicCard({ job_id: "j", status: "failed", state_version: 3, repo: { url: "u", owner: "o", name: "r", sha: "s" },
    extraction: { provider: "prune", model: "m", cost_usd: 0.0001, cost_without_prune_usd: 0.0003, latency_ms: 900 },
    coverage: { ...INCOMPLETE, receipt_signature: "zzz" }, steps: [], first_failure: null, updated_at: "u" });
  assert.equal(c.coverage.verdict, "incomplete");
  assert.ok(!JSON.stringify(c).includes("zzz"));
  assert.equal(c.extraction.cost_usd, 0.0001);
  assert.equal(c.extraction.cost_without_prune_usd, 0.0003);
});

test("merge rule: incomplete coverage on any failed run is grey not_verified; on a probed server pass it changes nothing", () => {
  for (const b of ["environment", undefined]) {
    const v = verdictOf(failed(b as any, INCOMPLETE, { owner: "someone", name: "app" }));
    assert.equal(v.outcome, "not_verified"); assert.equal(v.started_cold, "unknown");
  }
  const srv = { status: "passed", repo: { owner: "expressjs", name: "express" }, steps: [{ index: 0, command: "node app.js", status: "passed", kind: "server", http_status: 200, ready_url: "http://127.0.0.1:3000/" }] };
  for (const coverage of [INCOMPLETE, { verdict: "complete", reasons: [] }, null]) {
    const v = verdictOf({ ...srv, coverage }); assert.equal(v.outcome, "started"); assert.equal(v.started_cold, "yes");
  }
  const card = publicCard({ ...srv, job_id: "j", coverage: INCOMPLETE, first_failure: null, updated_at: "u" } as any);
  assert.equal(card.outcome, "started");
  assert.doesNotMatch(String(card.proof.text), /127\.0\.0\.1/); assert.match(String(card.proof.text), /on the runner's loopback/);
});

test("our known-fault fixture keeps its red README verdict when coverage v1 reports the README's own gap as incomplete", () => {
  const cov = { verdict: "incomplete", reasons: ["omitted prerequisite: Node.js dependencies (npm install)", "not complete: The README forgets to install dependencies"] };
  const v = verdictOf(failed("readme", cov));
  assert.equal(v.outcome, "readme_problem"); assert.equal(v.started_cold, "no");
  assert.equal(verdictOf(failed("readme", cov, { owner: "someone", name: "app" })).outcome, "not_verified");
});

test("public card shows the setup label and ColdStart's plan notes (P6)", () => {
  const c: any = publicCard({ job_id: "j", status: "passed", state_version: 3, repo: { url: "u", owner: "o", name: "r", sha: "s" },
    extraction: null, steps: [{ title: "ColdStart setup (not from the README): x", command: "go mod tidy", kind: "command", setup: true, status: "passed" },
      { title: "run", command: "go run main.go", kind: "command", status: "passed" }],
    runner_notes: ["README says to open localhost:8080/ping; that page was probed instead of '/'", 7], first_failure: null, updated_at: "u" } as any);
  assert.equal(c.steps[0].setup, true);
  assert.equal("setup" in c.steps[1], false);
  assert.deepEqual(c.runner_notes, ["README says to open localhost:8080/ping; that page was probed instead of '/'"]);
  assert.deepEqual((publicCard({ job_id: "k", status: "queued", state_version: 1, repo: { url: "u", owner: "o", name: "r", sha: null }, steps: [] } as any) as any).runner_notes, []);
});
