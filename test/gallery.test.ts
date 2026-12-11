// Gallery counts shown on the landing page. Run: node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { galleryCounts } from "../src/validate.ts";

test("gallery counts: an environment fault is never counted against the repo", () => {
  const c = galleryCounts([
    { status: "passed", started_cold: "yes", provider: "prune" },
    { status: "failed", started_cold: "no", first_failure: { blame: "readme" }, provider: "claude" },
    { status: "failed", started_cold: "no", first_failure: { blame: "prerequisite" } },
    { status: "failed", started_cold: "no", first_failure: { blame: "environment" } },
    { status: "incomplete", started_cold: "incomplete" },
    { status: "no_quickstart", started_cold: null },
  ]);
  assert.deepEqual(c, { total: 6, started_cold: 1, readme_problem: 1, needs_tool: 1, runner_problem: 2, no_quickstart: 1,
    failed_cold: 3, incomplete: 2, answered_by_prune: 1 });
  assert.equal(c.started_cold + c.readme_problem + c.needs_tool + c.runner_problem + c.no_quickstart, c.total);
  assert.equal(galleryCounts([]).total, 0);
});
