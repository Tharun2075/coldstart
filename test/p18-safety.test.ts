// P18 safety gate: green needs a real 2xx/3xx answer that is still there on a recheck, no build error, and red needs a full planner check. Synthetic payloads only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { verdictOf, sanitizeSteps, compileErrorText } from "../src/validate.ts";
import { compileErrorIn } from "../runner/execute.mjs";
import { decideCoverage, coverageTruncated, COVERAGE_MAX_CHARS } from "../runner/coverage.mjs";
import { unbuiltSource } from "../runner/infer.mjs";
import { applyContainer } from "../runner/publish.mjs";

const repo = { owner: "someone", name: "app" };
const srv = (extra: any = {}) => ({ index: 1, kind: "server", status: "passed", command: "npm run dev", http_status: 200, ready_url: "http://127.0.0.1:5173/", ...extra });
const run = (steps: any[], extra: any = {}) => verdictOf({ status: "passed", repo, coverage: { verdict: "complete" }, steps, ...extra });

test("a server that answered once but is gone on the recheck is grey, never started", () => {
  assert.equal(run([srv({ still_up: true })]).outcome, "started");
  const v = run([srv({ still_up: false, recheck_status: 0 })]);
  assert.notEqual(v.outcome, "started");
  assert.equal(v.outcome, "not_verified");
});

test("only HTTP 200-399 counts as an answer: 1xx, 4xx and 5xx are never green", () => {
  for (const code of [101, 404, 500]) assert.notEqual(run([srv({ http_status: code })]).outcome, "started", `HTTP ${code}`);
  assert.equal(run([srv({ http_status: 302 })]).outcome, "started");
});

test("a compile error recorded by the runner (full log, not just the tail) blocks green", () => {
  const v = run([srv({ compile_error: "ERROR in ./src/App.tsx 12:4 Module not found" })]);
  assert.equal(v.outcome, "not_verified");
  const [s] = sanitizeSteps([srv({ compile_error: "x".repeat(500), still_up: true, recheck_status: 200 })]) as any[];
  assert.equal(s.compile_error.length <= 200, true);
  assert.equal(s.still_up, true);
  assert.equal(s.recheck_status, 200);
});

test("runner and verdict share one compile-error rule", () => {
  for (const t of ["Failed to compile.", "webpack compiled with 3 errors", "Module not found: Error: Can't resolve './x'", "Build failed with 2 errors", "[vite] Internal server error: Failed to resolve import"]) {
    assert.ok(compileErrorIn(t), `runner: ${t}`);
    assert.ok(compileErrorText(t), `verdict: ${t}`);
  }
  for (const t of ["compiled successfully", "0 errors, 0 warnings", "webpack compiled with 0 errors"]) {
    assert.ok(!compileErrorIn(t), `runner: ${t}`);
    assert.ok(!compileErrorText(t), `verdict: ${t}`);
  }
});

const cdFail = { index: 0, command: "cd web", blame: "readme", absent_at_commit: true,
  evidence: [{ line: 9, text: "cd web" }], reason: "the README says cd web; no such folder" };
test("an absent-cd failure is red only after a complete planner check (missing, abstain, skipped: grey)", () => {
  const base = { status: "failed", repo, steps: [{ index: 0, status: "failed" }], first_failure: cdFail };
  assert.equal(verdictOf({ ...base, coverage: { verdict: "complete" } }).outcome, "readme_problem");
  for (const coverage of [undefined, { verdict: "skipped" }, { verdict: "incomplete" }])
    assert.equal(verdictOf({ ...base, coverage }).outcome, "not_verified", JSON.stringify(coverage));
});

test("coverage abstains on a truncated README and on a sparse {complete:true}", () => {
  const full = { complete: true, omitted_prerequisites: [], ordering_problems: [], cannot_execute: [] };
  assert.equal(decideCoverage(full).verdict, "plan");
  assert.equal(decideCoverage({ complete: true }).verdict, "abstain");
  assert.equal(decideCoverage(full, { truncated: true }).verdict, "abstain");
  assert.equal(coverageTruncated("short readme"), false);
  assert.equal(coverageTruncated("a line of text\n".repeat(Math.ceil(COVERAGE_MAX_CHARS / 10))), true);
});

test("a vite/react source index.html is never served static", () => {
  const vite = '<div id="root"></div><script type="module" src="/src/main.tsx"></script>';
  assert.match(String(unbuiltSource("index.html", vite, ["index.html", "vite.config.ts", "package.json"])), /bundled front end/);
  assert.match(String(unbuiltSource("public/index.html", '<link href="%PUBLIC_URL%/x.css">', ["public/index.html", "package.json"])), /bundled front end/);
  assert.equal(unbuiltSource("index.html", '<script src="app.js"></script>', ["index.html", "app.js"]), null);
});

test("a container counts only with a 2xx/3xx answer on a real port, never its own 'started' claim", () => {
  const body = () => ({ status: "no_quickstart", steps: [], runner_notes: [], error: null, first_failure: null, final_screenshot: null });
  const b1 = applyContainer(body(), { source: "dockerfile", file: "Dockerfile", started: true, http_status: null, host_port: 8080 }, 0);
  assert.notEqual(b1.status, "passed");
  const b2 = applyContainer(body(), { source: "dockerfile", file: "Dockerfile", started: true, http_status: 404, host_port: 8080 }, 0);
  assert.notEqual(b2.status, "passed");
  const b3 = applyContainer(body(), { source: "dockerfile", file: "Dockerfile", http_status: 200, host_port: 8080, first_bytes: "<html>" }, 0);
  assert.equal(b3.status, "passed");
});

test("no_quickstart only when no start candidate existed; a tried candidate is not_verified", () => {
  assert.equal(verdictOf({ status: "no_quickstart", repo, steps: [] }).outcome, "no_quickstart");
  const v = verdictOf({ status: "no_quickstart", repo, steps: [], inferred: { from: "package.json", reason: "npm start exited 1" } });
  assert.equal(v.outcome, "not_verified");
});
