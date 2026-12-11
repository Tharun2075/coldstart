// Fueler proof-of-work export. Run: node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { fuelerExport } from "../src/validate.ts";

const base = { job_id: "jnspkpvsayax", status: "failed", started_cold: "no", updated_at: "2026-12-11T19:00:00Z",
  repo: { owner: "Tharun2075", name: "coldstart-fixture-broken", sha: "aefcfe3" + "0".repeat(33) },
  steps: [{ command: "npm run dev" }], first_failure: { index: 0, command: "npm run dev", exit_code: 127, blame: "readme" } };

test("fueler export: fields, first failure and honest wording", () => {
  const f = fuelerExport(base, "https://coldstart.picchess.workers.dev");
  assert.equal(f.card_url, "https://coldstart.picchess.workers.dev/c/jnspkpvsayax");
  assert.equal(f.verdict, "no");
  assert.deepEqual(f.first_failure, { step: 1, command: "npm run dev", exit_code: 127 });
  assert.match(f.markdown, /fails cold/);
  assert.match(f.markdown, /`npm run dev` exited 127/);
  assert.equal(f.add_to_fueler, "https://fueler.io");
  assert.match(f.note, /does not post to Fueler/);
  const ok = fuelerExport({ ...base, started_cold: "yes", status: "passed", first_failure: null, steps: [{ command: "npm run dev", kind: "server", status: "passed", http_status: 200, ready_url: "http://127.0.0.1:5173/" }] }, "https://x");
  assert.match(ok.markdown, /server answered HTTP 200/);
  assert.match(ok.markdown, /on the runner's loopback \(port 5173\)/); assert.doesNotMatch(ok.markdown + JSON.stringify(ok), /127\.0\.0\.1|localhost/);
  assert.equal(ok.first_failure, null); assert.match(ok.markdown, /First failure: none/);
});
