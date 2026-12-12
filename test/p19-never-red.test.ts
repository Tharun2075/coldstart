// P19 safety audit: a third-party repo is never red unless the coverage pass checked the full README and said complete.
// Matrix over every red path (README blame, missing tool, absent cd folder) x every weak-coverage state. Synthetic payloads only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { verdictOf } from "../src/validate.ts";
import { decideCoverage } from "../runner/coverage.mjs";

const repo = { owner: "someone", name: "app" };
const asCard = (c: any) => ({ verdict: c.verdict === "plan" ? "complete" : "incomplete", reasons: c.reasons });
const full = { omitted_prerequisites: [], ordering_problems: [], cannot_execute: [] };
const weak: Record<string, any> = {
  "coverage missing": undefined,
  "coverage null": null,
  "planner down (coverage call failed)": { verdict: "incomplete", reasons: ["coverage call failed: HTTP 503"] },
  "truncated README": asCard(decideCoverage({ complete: true, ...full }, { truncated: true })),
  "sparse report": asCard(decideCoverage({ complete: true })),
  "no report": asCard(decideCoverage(null)),
};
const failures: Record<string, any> = {
  readme: { blame: "readme", reason: "npm run dev failed", absent_in_full_readme: true, evidence: [{ line: 4, text: "npm run dev" }] },
  needs_tool: { blame: "prerequisite", reason: "cargo: command not found", evidence: [{ line: 3, text: "cargo run" }] },
  absent_cd: { blame: "readme", reason: "folder server is absent", absent_at_commit: true, evidence: [{ line: 2, text: "cd server" }] },
};
const RED = new Set(["readme_problem", "needs_tool"]);

test("weak coverage states are never 'complete'", () => {
  for (const [name, c] of Object.entries(weak)) assert.notEqual(c?.verdict, "complete", name);
});

for (const [fname, ff] of Object.entries(failures))
  test(`third-party ${fname}: never red without a complete coverage pass`, () => {
    for (const [cname, coverage] of Object.entries(weak)) {
      const v = verdictOf({ status: "failed", repo, coverage, steps: [{ index: 1, kind: "install", status: "failed", command: "x" }], first_failure: { step: 1, ...ff } });
      assert.ok(!RED.has(v.outcome), `${fname} / ${cname} -> ${v.outcome}`);
    }
  });

test("planner produced no plan at all: grey, never red", () => {
  for (const coverage of [undefined, { verdict: "incomplete", reasons: ["empty draft"] }]) {
    const v = verdictOf({ status: "failed", repo, coverage, steps: [], first_failure: { blame: "readme", reason: "plan failed", absent_in_full_readme: true, evidence: [{ text: "npm start" }] } });
    assert.ok(!RED.has(v.outcome), v.outcome);
  }
});
