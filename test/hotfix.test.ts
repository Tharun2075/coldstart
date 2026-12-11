// Hotfix (review of P4): the ship gate must hold on every public surface, not only in the outcome.
import { test } from "node:test";
import assert from "node:assert/strict";
import { publicCard, publicGalleryDoc, publicRow } from "../src/public.ts";

// Shape of live cards wp68uurv2xse / 5j5pum9d2v2c: third-party repo, blame "readme" from the publish job.
const thirdPartyReadmeFault = {
  job_id: "wp68uurv2xse", status: "failed", state_version: 9,
  repo: { owner: "vuejs", name: "vue-hackernews-2.0", url: "https://github.com/vuejs/vue-hackernews-2.0", sha: "abc" },
  steps: [{ index: 0, command: "npm install", status: "failed", exit_code: 1 }],
  first_failure: { index: 0, command: "npm install", exit_code: 1, status: "failed", log: "ERESOLVE", blame: "readme",
    reason: "npm cannot resolve the repo's old dependency versions on current Node", suggestion: "Pin the Node version in the README",
    evidence: [{ n: 57, text: "npm install # or yarn" }] },
};

test("publicCard of a non-fixture README fault: no blame 'readme', no red tone, no fix suggestion", () => {
  const c = publicCard(thirdPartyReadmeFault);
  assert.equal(c.outcome, "not_verified");
  assert.equal(c.started_cold, "unknown");
  assert.notEqual(c.first_failure?.blame, "readme");
  assert.equal(c.first_failure?.tone, "undecided");
  assert.equal(c.first_failure?.suggestion, null);
  assert.doesNotMatch(JSON.stringify(c), /"blame":"readme"/);
  assert.doesNotMatch(JSON.stringify(c), /"tone":"fault"/);
  assert.notEqual(publicRow(thirdPartyReadmeFault).first_failure?.blame, "readme");
});

test("our fixture keeps its red README verdict, blame and suggestion", () => {
  const c = publicCard({ ...thirdPartyReadmeFault, repo: { ...thirdPartyReadmeFault.repo, owner: "Tharun2075", name: "coldstart-fixture-broken" } });
  assert.equal(c.outcome, "readme_problem");
  assert.equal(c.first_failure?.blame, "readme");
  assert.equal(c.first_failure?.tone, "fault");
  assert.match(String(c.first_failure?.suggestion), /Pin the Node/);
});

test("old KV gallery snapshot: stored outcomes are re-gated on read", () => {
  const doc = { generated_at: "2026-12-11T20:00:00Z", rows: [
    { job_id: "a", repo: "vuejs/vue-hackernews-2.0", outcome: "readme_problem", started_cold: "no", first_failure: { blame: "readme", reason: "x" } },
    { job_id: "b", repo: "foo/bar", outcome: "needs_tool", started_cold: "no", first_failure: { blame: "prerequisite", reason: "needs just" } },
    { job_id: "c", repo: "mfridman/tparse", outcome: "started", started_cold: "yes", proof: { kind: "cli", text: "go test exited 0" } },
    { job_id: "d", repo: "expressjs/express", outcome: "started", started_cold: "yes", proof: { kind: "server", text: "server answered HTTP 200" } },
    { job_id: "e", repo: "Tharun2075/coldstart-fixture-broken", outcome: "readme_problem", started_cold: "no", first_failure: { blame: "readme" } },
  ] };
  const g = publicGalleryDoc(doc);
  assert.deepEqual(g.rows.map((r: any) => r.outcome), ["not_verified", "not_verified", "smoke_passed", "started", "readme_problem"]);
  assert.equal(g.rows[0].first_failure.blame, null);
  assert.equal(g.rows[2].started_cold, "not_applicable");
  assert.equal(g.counts.started, 1);
  assert.equal(g.counts.smoke_passed, 1);
  assert.equal(g.counts.readme_problem, 1);
});
