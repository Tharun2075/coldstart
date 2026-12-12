// P17 verdict: fixes from the fresh-30 holdout (H3). Synthetic payloads only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { verdictOf } from "../src/validate.ts";

const repo = { owner: "someone", name: "WeatherDashBoard" };
const cdFail = { index: 0, command: "cd weather-dashboard", blame: "readme", absent_at_commit: true,
  evidence: [{ line: 54, text: "cd weather-dashboard" }], reason: "the README says cd weather-dashboard; no such folder" };

test("an absent-cd failure is never red while Prune was unavailable (coverage skipped)", () => {
  const v = verdictOf({ status: "failed", repo, coverage: { verdict: "skipped" }, steps: [{ index: 0, status: "failed" }], first_failure: cdFail });
  assert.notEqual(v.outcome, "readme_problem");
  assert.equal(v.outcome, "not_verified");
});

test("the same absent-cd failure with a checked plan stays red (P11 unchanged)", () => {
  const v = verdictOf({ status: "failed", repo, coverage: { verdict: "complete" }, steps: [{ index: 0, status: "failed" }], first_failure: cdFail });
  assert.equal(v.outcome, "readme_problem");
});

test("a quoted missing-tool failure is not red while coverage was skipped", () => {
  const v = verdictOf({ status: "failed", repo, coverage: { verdict: "skipped" }, steps: [{ index: 0, status: "failed" }],
    first_failure: { index: 0, blame: "prerequisite", evidence: [{ line: 3, text: "Install Go 1.22" }], reason: "go: not found" } });
  assert.equal(v.outcome, "not_verified");
});

test("HTTP 200 from a dev server whose log says 'compiled with 63 errors' is not_verified, never started", () => {
  const v = verdictOf({ status: "passed", repo, steps: [{ index: 0, kind: "command", status: "passed", log_tail: "added 900 packages" },
    { index: 1, kind: "server", status: "passed", http_status: 200, ready_url: "http://127.0.0.1:3000/", log_tail: "webpack compiled with 63 errors" }] });
  assert.equal(v.outcome, "not_verified");
  assert.match(v.reason ?? "", /63 compile errors/);
});

test("'Failed to compile' in a log also blocks green", () => {
  const v = verdictOf({ status: "passed", repo, steps: [{ index: 0, kind: "server", status: "passed", http_status: 200, log_tail: "Failed to compile.\n./src/App.js" }] });
  assert.equal(v.outcome, "not_verified");
});

test("'compiled with 0 errors' / 'Compiled successfully' stay started", () => {
  const v = verdictOf({ status: "passed", repo, steps: [{ index: 0, kind: "server", status: "passed", http_status: 200, log_tail: "Compiled successfully!\ncompiled with 0 errors" }] });
  assert.equal(v.outcome, "started");
});

test("README installs, ColdStart appended the start step, server answers 200: started_inferred with the reason", () => {
  const v = verdictOf({ status: "passed", repo, steps: [{ index: 0, kind: "command", status: "passed", command: "npm install" },
    { index: 1, kind: "server", status: "passed", http_status: 200, inferred: true, command: "npm run dev" }] });
  assert.equal(v.outcome, "started_inferred");
  assert.match(v.reason ?? "", /installs but never starts/);
});

test("an appended start step that fails is grey, never red", () => {
  const v = verdictOf({ status: "failed", repo, coverage: { verdict: "complete" },
    steps: [{ index: 0, kind: "command", status: "passed" }, { index: 1, kind: "server", status: "failed", inferred: true }],
    first_failure: { index: 1, blame: "readme", reason: "npm run dev exited 1" } });
  assert.equal(v.outcome, "not_verified");
});

test("Docker unreachable on our runner is inconclusive_runner even when coverage said incomplete", () => {
  const v = verdictOf({ status: "failed", repo, coverage: { verdict: "incomplete", reasons: ["needs a key"] }, steps: [{ index: 0, status: "failed" }],
    first_failure: { index: 0, command: "make dev", blame: "environment", reason: "our runner could not give the step a Docker daemon (none is given to repository code)" } });
  assert.equal(v.outcome, "inconclusive_runner");
  assert.match(String(v.reason), /Docker/);
});
