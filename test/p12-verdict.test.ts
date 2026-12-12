// P12 verdict: a run planned from the project's standard files (README gives no run steps). Synthetic payloads only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { galleryCounts, sanitizeSteps, verdictOf } from "../src/validate.ts";

const inferred = { from: "client/package.json", note: "README gives no run steps; we tried the standard way from client/package.json" };
const srv = (http_status: number) => ({ kind: "server", status: "passed", http_status, ready_url: "http://127.0.0.1:3000/", inferred: true });

test("a server answering HTTP 200 on a standard-files plan is started_inferred, never started cold", () => {
  const v = verdictOf({ status: "passed", inferred, steps: [{ kind: "command", status: "passed", inferred: true }, srv(200)] });
  assert.equal(v.outcome, "started_inferred");
  assert.equal(v.started_cold, "not_applicable");
  assert.equal(v.proof?.kind, "server");
  assert.match(v.proof?.text ?? "", /HTTP 200/);
  assert.match(v.reason ?? "", /README gives no run steps; we tried the standard way from client\/package\.json/);
});

test("a failed standard start stays grey not_verified (a candidate existed) and never blames the README", () => {
  const v = verdictOf({ status: "failed", inferred, error: "step 2 failed",
    first_failure: { step: 2, blame: "readme", reason: "npm run start exited 1" }, steps: [{ kind: "command", status: "passed" }, { kind: "server", status: "failed" }] });
  assert.equal(v.outcome, "not_verified");
  assert.match(v.reason ?? "", /did not verify \(npm run start exited 1\)/);
});

test("an HTTP 404 answer is not a start; a passed run with no server is not one either", () => {
  assert.equal(verdictOf({ status: "passed", inferred, steps: [srv(404)] }).outcome, "not_verified");
  assert.match(verdictOf({ status: "passed", inferred, steps: [srv(404)] }).reason ?? "", /HTTP 404/);
  assert.match(verdictOf({ status: "passed", inferred, steps: [{ kind: "command", status: "passed" }] }).reason ?? "", /no server answered/);
});

test("a Dockerfile-only plan gives its reason; a README plan is unchanged", () => {
  const v = verdictOf({ status: "no_quickstart", inferred: { from: "Dockerfile", reason: "only a Dockerfile, and the runner has no container daemon" }, steps: [] });
  assert.equal(v.outcome, "not_verified");
  assert.match(v.reason ?? "", /from Dockerfile did not verify \(only a Dockerfile, and the runner has no container daemon\)/);
  assert.equal(verdictOf({ status: "no_quickstart", steps: [] }).reason, null);
});

test("gallery counts keep started_inferred apart from started cold; steps keep the inferred mark", () => {
  const c = galleryCounts([{ outcome: "started_inferred" }, { outcome: "started" }] as any);
  assert.equal(c.started_inferred, 1);
  assert.equal(c.started, 1);
  assert.equal(sanitizeSteps([{ ...srv(200), title: "Run", command: "npm run start", cwd: "." }])[0]?.inferred, true);
});
