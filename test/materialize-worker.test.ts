// Worker side of materialize steps: the file record is typed and public, never the content; a written file is
// setup only and can never make a run "smoke_passed" or "steps_passed" by itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import { sanitizeFile, sanitizeSteps, verdictOf } from "../src/validate.ts";
import { publicCard } from "../src/public.ts";

const FILE = { path: "app.py", lines: [23, 30], sha256: "d".repeat(64), bytes: 126, anchor: "header" };
const write = { title: "Save the README's code as app.py", command: "write app.py (README lines 23–30, sha256 dddddddddddd)",
  kind: "materialize", file: FILE, status: "passed", exit_code: 0, content_b64: "aGk=" };

test("sanitizeSteps keeps a typed file record and drops content; a bad record makes it a plain command", () => {
  const [s] = sanitizeSteps([write]);
  assert.equal(s.kind, "materialize");
  assert.deepEqual((s as any).file, FILE);
  assert.equal((s as any).content_b64, undefined);
  for (const bad of [{ ...FILE, path: "../x.py" }, { ...FILE, path: ".bashrc" }, { ...FILE, sha256: "x" }, { ...FILE, bytes: 99999 }, { ...FILE, lines: [1] }]) {
    assert.equal(sanitizeFile(bad), null);
    assert.equal(sanitizeSteps([{ ...write, file: bad }])[0].kind, "command");
  }
  assert.deepEqual(sanitizeFile({ ...FILE, path: ".env.example" })?.path, ".env.example");
});

test("verdict: a written file is never the proof", () => {
  const steps = sanitizeSteps([write, { command: "python app.py", kind: "command", status: "passed", exit_code: 0 }]);
  const v = verdictOf({ status: "passed", steps });
  assert.equal(v.outcome, "smoke_passed");
  assert.match(v.proof!.text, /python app\.py exited 0/);
  const onlyInstall = sanitizeSteps([write, { command: "pip install flask", kind: "command", status: "passed", exit_code: 0 }]);
  assert.equal(verdictOf({ status: "passed", steps: onlyInstall }).outcome, "steps_passed");
});

test("public card shows the file record on the step", () => {
  const c: any = publicCard({ job_id: "x", status: "running", steps: sanitizeSteps([write]) });
  assert.deepEqual(c.steps[0].file, FILE);
  assert.equal(c.steps[0].kind, "materialize");
});
