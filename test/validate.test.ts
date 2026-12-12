// Unit tests for callback hardening. Run: node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanStepEvent, finalBindingError, MAX_FINAL_STEPS, sanitizeSteps } from "../src/validate.ts";

test("progress step event: index must be an in-range integer", () => {
  assert.equal(cleanStepEvent({ index: 3, status: "passed" }, 3), "unknown step index");
  assert.equal(cleanStepEvent({ index: -1, status: "passed" }, 3), "unknown step index");
  assert.equal(cleanStepEvent({ index: "0", status: "passed" }, 3), "unknown step index");
  assert.equal(cleanStepEvent({ index: 0.5, status: "passed" }, 3), "unknown step index");
  assert.equal(cleanStepEvent({ index: "__proto__", status: "passed" }, 3), "unknown step index");
});

test("progress step event: only allowlisted, typed fields survive", () => {
  const r = cleanStepEvent({ index: 1, status: "failed", exit_code: 127, duration_ms: 40,
    log_tail: "x".repeat(20000), command: "rm -rf /", title: "<img onerror>", screenshot: "evil" }, 2);
  assert.ok(typeof r !== "string");
  assert.deepEqual(Object.keys(r.fields).sort(), ["duration_ms", "exit_code", "log_tail", "status"]);
  assert.equal(r.fields.log_tail.length, 16384);
  assert.equal(cleanStepEvent({ index: 0, status: "hacked" }, 1), "bad step status");
  assert.equal(cleanStepEvent({ index: 0, status: "passed", exit_code: "0" }, 1), "bad exit_code");
  assert.equal(cleanStepEvent({ index: 0, status: "passed", duration_ms: -5 }, 1), "bad duration_ms");
  assert.equal(cleanStepEvent({ index: 0, status: "passed", log_tail: { a: 1 } }, 1), "bad log_tail");
});

test("final callback: run identity is bound to the recorded run", () => {
  assert.equal(finalBindingError("111", null, { run_id: "222" }), "run does not belong to this job");
  assert.equal(finalBindingError("111", null, { run_id: 111 }), null);
});

test("final callback: source_sha must match the running callback", () => {
  const a = "a".repeat(40), b = "b".repeat(40);
  assert.match(finalBindingError("1", a, { run_id: "1", source_sha: b })!, /source_sha differs/);
  assert.equal(finalBindingError("1", a, { run_id: "1", source_sha: a }), null);
  assert.equal(finalBindingError("1", a, { run_id: "1", source_sha: "not-a-sha" }), "bad source_sha");
});

test("final steps are sanitised", () => {
  const s = sanitizeSteps([{ title: 1, command: "npm ci", status: "weird", exit_code: "0", screenshot: "data:image/png;base64,AAA", extra: "x" }]);
  assert.equal(s[0].status, "not_run");
  assert.equal(s[0].exit_code, null);
  assert.equal(s[0].screenshot, null);
  assert.equal((s[0] as any).extra, undefined);
  assert.equal(sanitizeSteps(new Array(12).fill({})).length, MAX_FINAL_STEPS);
});
