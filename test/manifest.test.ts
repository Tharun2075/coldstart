// W3: "Judge action" wording per outcome and the run manifest on each card (only recorded fields).
import { test } from "node:test";
import assert from "node:assert/strict";
import { JUDGE_ACTION, judgeAction, OUTCOMES } from "../src/validate.ts";
import { publicCard, publicGalleryDoc, publicRow, runManifest } from "../src/public.ts";
import { readmeDigest } from "../runner/publish.mjs";

test("judge action: the wording the brief asks for, one per outcome, never an automatic fail", () => {
  assert.equal(judgeAction("started"), "Ran cold; open the app proof");
  assert.equal(judgeAction("smoke_passed"), "CLI only; check the app by hand if it matters");
  assert.equal(judgeAction("readme_problem"), "Flag for human review: README step missing");
  assert.equal(judgeAction("not_verified"), "Not decided; check by hand");
  assert.equal(judgeAction("inconclusive_runner"), "Not decided; check by hand");
  assert.equal(judgeAction("no_quickstart"), "No quickstart to run");
  for (const o of OUTCOMES) {
    assert.ok(JUDGE_ACTION[o], `${o} has a judge action`);
    assert.doesNotMatch(JUDGE_ACTION[o], /auto|fail/i, `${o} never says auto-fail`);
  }
  assert.equal(judgeAction(null), null);          // still running
  assert.equal(judgeAction("__proto__"), null);   // not an outcome
});

const SHA = "a".repeat(40);
const base = (over: any = {}) => ({
  job_id: "abcd1234", status: "passed", state_version: 4, repo: { owner: "o", name: "r", url: "https://github.com/o/r", sha: SHA },
  created_at: "2026-12-11T22:00:00.000Z", updated_at: "2026-12-11T22:05:00.000Z", machine: "Ubuntu 26.04 + Node 24.22.3",
  readme_sha256: "b".repeat(64),
  timing: { dispatched_at: "2026-12-11T22:00:30.000Z", running_at: "2026-12-11T22:01:30.000Z", finished_at: "2026-12-11T22:04:00.000Z" },
  steps: [{ index: 0, command: "npm i", kind: "command", status: "passed", duration_ms: 4000 },
          { index: 1, command: "npm start", kind: "server", status: "passed", duration_ms: 1000, http_status: 200, ready_url: "http://127.0.0.1:3000/", ready_url_hit: "http://127.0.0.1:3000/" }],
  ...over,
});

test("run manifest: SHA, short README digest, tools, measured queue vs exec time, probe result", () => {
  const m: any = runManifest(base());
  assert.equal(m.commit_sha, SHA);
  assert.equal(m.readme_sha256, "bbbbbbbbbbbb");
  assert.equal(m.tools, "Ubuntu 26.04 + Node 24.22.3");
  assert.deepEqual(m.timing, { queue_ms: 30000, start_ms: 60000, exec_ms: 5000, total_ms: 240000 });
  assert.equal(m.probe.result, "HTTP 200");
  assert.match(m.probe.at, /loopback \(port 3000\)/); // runner address scrubbed like every public run text
  const card: any = publicCard(base());
  assert.equal(card.judge_action, "Ran cold; open the app proof");
  assert.deepEqual(card.manifest, m);
  assert.equal(publicRow(base()).judge_action, "Ran cold; open the app proof");
});

test("run manifest leaves out what the run did not record, never invents it", () => {
  const legacy: any = runManifest(base({ readme_sha256: undefined, timing: undefined, machine: null }));
  assert.deepEqual(Object.keys(legacy).sort(), ["commit_sha", "probe", "timing"]);
  assert.deepEqual(legacy.timing, { exec_ms: 5000 }); // step times were measured; queue/start were not recorded
  assert.equal(runManifest(base({ readme_sha256: "not-hex" })).readme_sha256, undefined);
  const cli: any = runManifest(base({ steps: [{ index: 0, command: "tparse", kind: "command", status: "passed", duration_ms: 10 }] }));
  assert.equal(cli.probe.result, "not probed: the README plan has no server step");
  const noAnswer: any = runManifest(base({ status: "failed", steps: [{ index: 0, command: "npm run dev", kind: "server", status: "failed", duration_ms: 10 }] }));
  assert.match(noAnswer.probe.result, /no HTTP answer recorded \(server step failed\)/);
  const running: any = runManifest(base({ status: "running", repo: { owner: "o", name: "r", url: "u", sha: null }, machine: null, readme_sha256: null, timing: {} }));
  assert.equal(running, null);
});

test("gallery rows get the judge action from the outcome AFTER today's gates", () => {
  const doc = publicGalleryDoc({ rows: [{ job_id: "abcd", repo: "x/y", outcome: "readme_problem", first_failure: { blame: "readme", reason: "r" } }] });
  assert.equal(doc.rows[0].outcome, "not_verified");                 // third-party README blame is gated to grey
  assert.equal(doc.rows[0].judge_action, "Not decided; check by hand");
});

test("README digest: sha256 of the README GitHub serves at the SHA; any failure leaves it out", async () => {
  const plan = { owner: "o", name: "r", sha: SHA };
  let url = "";
  const ok = async (u: string) => { url = u; return new Response("# hi\n"); };
  const { createHash } = await import("node:crypto");
  assert.equal(await readmeDigest(plan, ok as any, ""), createHash("sha256").update("# hi\n").digest("hex"));
  assert.equal(url, `https://api.github.com/repos/o/r/readme?ref=${SHA}`);
  assert.equal(await readmeDigest(plan, (async () => new Response("no", { status: 404 })) as any, ""), null);
  assert.equal(await readmeDigest(plan, (async () => { throw new Error("net"); }) as any, ""), null);
  assert.equal(await readmeDigest({ owner: "o", name: "r", sha: "short" }, ok as any, ""), null);
});
