// P18 fix 3: the README attempt and our retry are kept apart; a retry never turns a README step green.
import { test } from "node:test";
import assert from "node:assert/strict";
import { verdictOf, FIXED_LABEL, sanitizeSteps } from "../src/validate.ts";
import { attemptOf, MAX_RETRIES_PER_JOB } from "../runner/execute.mjs";

const server = (extra: any = {}) => ({ index: 1, kind: "server", command: "npm start", status: "passed", http_status: 200,
  ready_url_hit: "http://localhost:3000/", still_up: true, log_tail: "ready", ...extra });
const install = (extra: any = {}) => ({ index: 0, kind: "command", command: "npm install", status: "passed", exit_code: 0, log_tail: "added 1", ...extra });
const run = (steps: any[]) => verdictOf({ status: "passed", steps, repo: { owner: "a", name: "b" } });

test("a clean README run is still started", () => {
  assert.equal(run([install(), server()]).outcome, "started");
});

test("an install that passed only after our fix is not a README green", () => {
  const fix = "npm peer conflict; retried with --legacy-peer-deps";
  const v = run([install({ fixed_by: fix, attempts: [attemptOf("npm install", 1, "failed", null), attemptOf("npm install --legacy-peer-deps", 0, "passed", fix)] }), server()]);
  assert.equal(v.outcome, "started_inferred");
  assert.equal(v.started_cold, "not_applicable");
  assert.equal(v.proof?.label, FIXED_LABEL);
  assert.match(String(v.reason), /failed as written.*legacy-peer-deps/);
});

test("a server that answered only after our fix is not a README green", () => {
  const v = run([install(), server({ fixed_by: "OpenSSL 3; retried with NODE_OPTIONS=--openssl-legacy-provider" })]);
  assert.equal(v.outcome, "started_inferred");
});

test("an earlier failed attempt does not block a clean retry, and the smoke check names the fix", () => {
  const v = run([install({ fixed_by: "pnpm build block; approved builds" }), { index: 1, kind: "command", command: "node cli.js --help", status: "passed", exit_code: 0, log_tail: "usage" }]);
  assert.equal(v.outcome, "smoke_passed");
  assert.match(String(v.reason), /failed as written/);
});

test("attempt records are bounded and typed", () => {
  const a = attemptOf("x".repeat(900), 2, "failed", "y".repeat(900));
  assert.equal(a.command.length, 300); assert.equal(a.fix?.length, 200); assert.equal(a.exit_code, 2);
  assert.equal(attemptOf("c", undefined, "timed_out", null).exit_code, null);
  assert.ok(MAX_RETRIES_PER_JOB >= 1 && MAX_RETRIES_PER_JOB <= 4);
});

test("the server keeps fixed_by and attempts through its step cleaner, so a fixed green stays labelled", () => {
  const raw = [install({ fixed_by: "added --legacy-peer-deps", attempts: [
    { command: "npm install", exit_code: 1, status: "failed", fix: null, extra: "dropped" },
    { command: "npm install --legacy-peer-deps", exit_code: 0, status: "passed", fix: "added --legacy-peer-deps" },
    { command: "third", exit_code: 0, status: "passed" }] }), server()];
  const steps = sanitizeSteps(raw);
  assert.equal(steps[0].fixed_by, "added --legacy-peer-deps");
  assert.equal(steps[0].attempts.length, 2);
  assert.deepEqual(Object.keys(steps[0].attempts[0]).sort(), ["command", "exit_code", "fix", "status"]);
  const v = run(steps);
  assert.equal(v.outcome, "started_inferred");
  assert.equal(v.proof?.label, FIXED_LABEL);
  // fixed_by on a failed step is dropped
  assert.equal(sanitizeSteps([install({ status: "failed", exit_code: 1, fixed_by: "x" })])[0].fixed_by, undefined);
});
