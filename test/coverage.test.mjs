// Coverage pass (runner/coverage.mjs): the fixed plan/abstain rule and the Prune call, with a fake fetch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { coveragePass, decideCoverage, coverageContext, pruneMeta } from "../runner/coverage.mjs";

const README = "# demo\n\n## Run\n\n```sh\nnpm install\nnpm run dev\n```\n";
const DRAFT = [{ command: "npm install", kind: "command" }, { command: "npm run dev", kind: "server", ready_url: "http://127.0.0.1:5173/" }];
const ENV = { PRUNE_API_KEY: "test-key", PRUNE_MODEL: "gemini-3.5-flash-lite" };
const clean = { omitted_prerequisites: [], wrong_section: { is_wrong: false, note: "" }, ordering_problems: [], cannot_execute: [], complete: true, reason: "ok" };

function fakeFetch(body, { status = 200, headers = {} } = {}) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  };
  return { f, calls };
}
const openAi = (obj, meta = {}) => ({ choices: [{ message: { content: JSON.stringify(obj) } }], model: "gemini-3.5-flash-lite", prune_metadata: meta });
const gemini = (text, meta = {}) => ({ candidates: [{ content: { parts: [{ text }] } }], modelVersion: "gemini-3.5-flash-lite", usageMetadata: { totalTokenCount: 900 }, prune_metadata: meta });

test("rule: complete with no findings is a plan", () => {
  assert.deepEqual(decideCoverage(clean), { verdict: "plan", reasons: [] });
});

test("rule: any finding or a missing 'complete' abstains, even if the model says complete", () => {
  for (const extra of [
    { omitted_prerequisites: [{ what: "pip install flask" }] },
    { wrong_section: { is_wrong: true, note: "global install section" } },
    { ordering_problems: [{ note: "dev before install" }] },
    { cannot_execute: [{ command: "npm create astro@latest", reason: "interactive" }] },
    { complete: false, reason: "needs an API key" },
    { complete: "yes" },
  ]) {
    const d = decideCoverage({ ...clean, ...extra });
    assert.equal(d.verdict, "abstain", JSON.stringify(extra));
    assert.ok(d.reasons.length >= 1);
  }
  assert.equal(decideCoverage(null).verdict, "abstain");
});

test("call: sends the full line-numbered README and the draft to Prune; OpenAI-style answer", async () => {
  const { f, calls } = fakeFetch(openAi(clean, { cache_hit: false, cache_type: "miss", provider: "gemini", cost_with_prune_usd: 0.0005, receipt_signature: "sig" }));
  const out = await coveragePass(ENV, "o/demo", README, DRAFT, f);
  assert.equal(out.verdict, "plan");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.withprune.com/v1/chat/completions");
  assert.equal(calls[0].init.headers.authorization, "Bearer test-key");
  assert.equal(calls[0].body.model, "gemini-3.5-flash-lite");
  const user = calls[0].body.messages[1].content;
  assert.match(user, /L6: npm install/);
  assert.match(user, /"command":"npm run dev"/);
  assert.equal(out.meta.cache_hit, false);
  assert.equal(out.meta.cost_with_prune_usd, 0.0005);
  assert.equal(out.meta.receipt_present, true);
});

test("call: Gemini-native body with a fenced reply and header receipt; a finding abstains", async () => {
  const report = { ...clean, complete: false, cannot_execute: [{ command: "export OPENAI_API_KEY=<key>", reason: "secret" }] };
  const { f } = fakeFetch(gemini("```json\n" + JSON.stringify(report) + "\n```", { cache_hit: true }), { headers: { "x-prune-receipt-signature": "abc" } });
  const out = await coveragePass(ENV, "o/demo", README, DRAFT, f);
  assert.equal(out.verdict, "abstain");
  assert.match(out.reasons.join(" "), /cannot execute \(secret\)/);
  assert.equal(out.meta.cache_hit, true);
  assert.equal(out.meta.receipt_present, true);
  assert.deepEqual(out.meta.usage, { totalTokenCount: 900 });
});

test("fail closed: HTTP error, bad JSON and an empty draft all abstain without throwing", async () => {
  const e500 = await coveragePass(ENV, "o/demo", README, DRAFT, fakeFetch({ error: "x" }, { status: 500 }).f);
  assert.equal(e500.verdict, "abstain");
  assert.match(e500.reasons[0], /coverage call failed: coverage HTTP 500/);
  const bad = await coveragePass(ENV, "o/demo", README, DRAFT, fakeFetch(gemini("not json at all")).f);
  assert.equal(bad.verdict, "abstain");
  const { f, calls } = fakeFetch(openAi(clean));
  const empty = await coveragePass(ENV, "o/demo", README, [], f);
  assert.equal(empty.verdict, "abstain");
  assert.equal(calls.length, 0);
});

test("context and metadata helpers", () => {
  const ctx = coverageContext("o/demo", README, DRAFT);
  assert.match(ctx, /^Repository: o\/demo/);
  assert.match(ctx, /L1: # demo/);
  assert.doesNotMatch(ctx, /^\d+\| /m); // Prune firewall blocks "N| " lines (P14 403)
  const h = new Headers({ "x-prune-cache-hit": "true", "x-prune-provider": "gemini" });
  const m = pruneMeta({}, h);
  assert.equal(m.cache_hit, true);
  assert.equal(m.provider, "gemini");
  assert.equal(m.receipt_present, false);
});
