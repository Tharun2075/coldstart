// Gallery counts shown on the landing page. Run: node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { galleryCounts, verdictOf } from "../src/validate.ts";

test("gallery counts: by outcome; a runner fault or unfinished run is never counted against the repo", () => {
  const rows = [
    { status: "passed", steps: [{ status: "passed", kind: "server", command: "npm run dev", http_status: 200, ready_url: "http://127.0.0.1:5173/" }] },
    { status: "passed", steps: [{ status: "passed", kind: "command", command: "npm install" }, { status: "passed", kind: "command", command: "npm test" }] },
    { status: "failed", first_failure: { blame: "readme" } },
    { status: "failed", coverage: { verdict: "complete" }, first_failure: { blame: "prerequisite", evidence: [{ n: 3, text: "Requires: just" }] } }, // quoted README line
    { status: "failed", first_failure: { blame: "environment" } },
    { status: "incomplete", error: "Execute job produced no result" },
    { status: "no_quickstart" },
  ].map((p: any) => ({ ...verdictOf(p), provider: p.status === "passed" ? "prune" : null }));
  const c = galleryCounts(rows);
  assert.deepEqual(c, { total: 7, started: 1, smoke_passed: 0, security_selftest: 0, steps_passed: 1, readme_problem: 0, needs_tool: 1, inconclusive_runner: 2, not_verified: 1, no_quickstart: 1, started_inferred: 0,
    answered_by_prune: 2, started_cold: 1, failed_cold: 1, runner_problem: 2, incomplete: 2 });
  assert.equal(c.started + c.smoke_passed + c.security_selftest + c.steps_passed + c.readme_problem + c.needs_tool + c.inconclusive_runner + c.not_verified + c.no_quickstart, c.total);
  assert.equal(galleryCounts([]).total, 0);
});
