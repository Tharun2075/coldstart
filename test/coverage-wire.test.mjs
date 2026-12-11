// Coverage pass wired into the product (runner/extract.mjs coverageFor), with a fake fetch: complete keeps the plan,
// incomplete carries the reasons, Prune unavailable or a failed call is "skipped" (today's rules). No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { coverageFor } from "../runner/extract.mjs";
import { buildFinal } from "../runner/publish.mjs";

const README = "# demo\n\n## Run\n\n```sh\nnpm install\nnpm run dev\n```\n";
const STEPS = [{ command: "npm install", kind: "command" }, { command: "npm run dev", kind: "server", ready_url: "http://127.0.0.1:5173/" }];
const ENV = { PRUNE_API_KEY: "test-key", PRUNE_MODEL: "gemini-3.5-flash-lite" };
const clean = { omitted_prerequisites: [], wrong_section: { is_wrong: false, note: "" }, ordering_problems: [], cannot_execute: [], complete: true, reason: "ok" };
const reply = (obj, meta = {}) => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] } }], modelVersion: "gemini-3.5-flash-lite", prune_metadata: meta });
function fake(body, { status = 200, headers = {} } = {}) {
  const calls = [];
  const f = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } }); };
  return { f, calls };
}

test("complete: the plan is kept and the card gets verdict, latency, cache hit, receipt present and reported cost", async () => {
  const { f, calls } = fake(reply(clean, { cache_hit: true, receipt_signature: "sig-not-copied", cost_with_prune_usd: 0 }));
  const c = await coverageFor(ENV, "prune", "o/r", README, STEPS, f);
  assert.equal(calls.length, 1);
  assert.equal(c.verdict, "complete");
  assert.deepEqual(c.reasons, []);
  assert.equal(c.cache_hit, true);
  assert.equal(c.receipt_present, true);
  assert.equal(c.cost_usd, 0);
  assert.equal(c.prompt_version, "v2");
  assert.ok(Number.isInteger(c.latency_ms));
  assert.ok(!JSON.stringify(c).includes("sig-not-copied"), "the receipt value is never copied");
  assert.match(calls[0].body.messages[0].content, /BASELINE/, "v2 prompt carries the baseline list");
});

test("incomplete: the coverage reasons are listed (never README blame)", async () => {
  const { f } = fake(reply({ ...clean, cannot_execute: [{ command: "npm create x", reason: "interactive" }], complete: false, reason: "wizard" }),
    { headers: { "x-prune-cache-hit": "false", "x-prune-receipt-signature": "abc" } });
  const c = await coverageFor(ENV, "prune", "o/r", README, STEPS, f);
  assert.equal(c.verdict, "incomplete");
  assert.ok(c.reasons.some((r) => r.startsWith("cannot execute (interactive)")));
  assert.equal(c.cache_hit, false);
  assert.equal(c.receipt_present, true);
});

test("Prune unavailable: no call is made and the card notes 'coverage check skipped'", async () => {
  for (const [env, provider] of [[ENV, "claude"], [ENV, "rule-based extractor"], [{}, "prune"]]) {
    const { f, calls } = fake(reply(clean));
    const c = await coverageFor(env, provider, "o/r", README, STEPS, f);
    assert.equal(calls.length, 0);
    assert.equal(c.verdict, "skipped");
    assert.match(c.reasons[0], /^coverage check skipped/);
  }
});

test("a failed coverage call is 'skipped', not a verdict", async () => {
  const { f } = fake({ error: "boom" }, { status: 503 });
  const c = await coverageFor(ENV, "prune", "o/r", README, STEPS, f);
  assert.equal(c.verdict, "skipped");
  assert.match(c.reasons[0], /coverage check skipped: the coverage call failed \(coverage HTTP 503\)/);
});

test("COVERAGE_PROMPT=v1 keeps the round-1 prompt (no baseline list)", async () => {
  const { f, calls } = fake(reply(clean));
  const c = await coverageFor({ ...ENV, COVERAGE_PROMPT: "v1" }, "prune", "o/r", README, STEPS, f);
  assert.equal(c.prompt_version, "v1");
  assert.doesNotMatch(calls[0].body.messages[0].content, /BASELINE/);
});

test("publish carries the coverage record and the reported extraction cost to the final callback", () => {
  const plan = { job_id: "j1", sha: "a".repeat(40), extraction: { provider: "prune", model: "m", cost_usd: 0.00012, cost_without_prune_usd: 0.0004 },
    coverage: { verdict: "incomplete", reasons: ["ordering: x"] }, steps: [] };
  const body = buildFinal(plan, { steps: [] }, {});
  assert.equal(body.coverage.verdict, "incomplete");
  assert.equal(body.extraction.cost_usd, 0.00012);
  assert.equal(body.extraction.cost_without_prune_usd, 0.0004);
});
