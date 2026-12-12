// P5: a README fault on a repository that is not our fixture is red only with full proof; anything less stays grey.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decideBlame, readmeEvidence } from "../runner/blame.mjs";
import { thirdPartyRedProof, verdictOf } from "../src/validate.ts";
import { gateStoredRow } from "../src/public.ts";

const REPO = { owner: "someone", name: "demo-app" };
const md = "# demo\n## Quickstart\n```bash\nnpm run dev\n```";
const step = { index: 0, command: "npm run dev", status: "failed", exit_code: 127, log_tail: "sh: 1: vite: not found" };
const card = (coverage: any, patch: any = {}) => {
  const first_failure = { ...step, ...decideBlame(step, { evidence: readmeEvidence(md, ["npm run dev"]), ran: ["npm run dev"] }), ...patch };
  return { first_failure, ...verdictOf({ status: "failed", first_failure, repo: REPO, coverage }) };
};

test("third-party red allowed: README blame + coverage complete + step absent from full README + quoted lines", () => {
  const c = card({ verdict: "complete" });
  assert.equal(c.first_failure.absent_in_full_readme, true);
  assert.equal(c.outcome, "readme_problem");
  assert.equal(c.started_cold, "no");
  assert.deepEqual(c.first_failure.evidence, [{ n: 4, text: "npm run dev" }]);
  assert.equal(thirdPartyRedProof({ first_failure: c.first_failure, coverage: { verdict: "complete" } }), true);
});

test("third-party red refused -> grey when any proof part is missing", () => {
  for (const [why, cov, patch] of [
    ["coverage skipped", { verdict: "skipped" }, {}],
    ["coverage incomplete", { verdict: "incomplete" }, {}],
    ["no coverage", undefined, {}],
    ["step not checked as absent", { verdict: "complete" }, { absent_in_full_readme: undefined }],
    ["no quoted lines", { verdict: "complete" }, { evidence: [] }],
    ["more than 3 quoted lines", { verdict: "complete" }, { evidence: [1, 2, 3, 4].map((n) => ({ n, text: "x" })) }],
    ["environment fault", { verdict: "complete" }, { blame: "environment" }],
  ] as const) {
    const c = card(cov, patch);
    assert.notEqual(c.outcome, "readme_problem", why);
    assert.equal(c.started_cold, "unknown", why);
  }
});

test("stored gallery rows: proven third-party red stays red, unproven red goes grey", () => {
  const row = { repo: "someone/demo-app", outcome: "readme_problem", started_cold: "no",
    first_failure: { blame: "readme", reason: "x", evidence: [{ n: 4, text: "npm run dev" }], red_proof: true } };
  assert.equal(gateStoredRow(row).outcome, "readme_problem");
  assert.equal(gateStoredRow({ ...row, first_failure: { ...row.first_failure, red_proof: false } }).outcome, "not_verified");
  assert.equal(gateStoredRow({ ...row, first_failure: { ...row.first_failure, evidence: [] } }).outcome, "not_verified");
});
