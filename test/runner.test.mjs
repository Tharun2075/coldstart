// Window badge maths, window parsing, and provider chain order with a fake fetch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_WINDOW, parseWindow, windowBadge } from "../runner/lib.mjs";
import { buildChain, replyText, runChain } from "../runner/extract.mjs";

const W = DEFAULT_WINDOW;
test("window badge: all inside / before / after / none", () => {
  assert.equal(windowBadge(["2026-12-12T10:00:00+05:30", "2026-12-11T18:30:00Z"], W).state, "all_in_window");
  const b = windowBadge(["2026-12-10T00:00:00Z", "2026-12-12T00:00:00Z", "2026-12-13T06:31:00Z", "2026-12-14T00:00:00Z"], W);
  assert.deepEqual([b.total, b.before, b.inside, b.after, b.state], [4, 1, 1, 2, "outside_window"]);
  assert.equal(windowBadge(["2026-12-13T06:30:00Z"], W).state, "all_in_window"); // end is inclusive
  assert.equal(windowBadge([], W).state, "no_commits");
  // IST offset: 2026-12-12T00:00+05:30 = 2026-12-11T18:30Z, exactly the start
  assert.equal(windowBadge(["2026-12-12T00:00:00+05:30"], W).before, 0);
});

test("window parsing: valid range kept, junk or >31 days falls back to default", () => {
  assert.deepEqual(parseWindow("2026-11-01T00:00:00.000Z..2026-11-02T00:00:00.000Z").start, "2026-11-01T00:00:00.000Z");
  assert.deepEqual(parseWindow("nonsense"), DEFAULT_WINDOW);
  assert.deepEqual(parseWindow("2026-01-01T00:00:00Z..2026-03-01T00:00:00Z"), DEFAULT_WINDOW);
});

const ok = (body) => ({ ok: true, status: 200, json: async () => body });
const STEPS = '{"steps":[{"title":"t","command":"npm test"}]}';
test("provider chain: Prune first when PRUNE_API_KEY exists, with receipt", async () => {
  const urls = [];
  const f = async (u) => { urls.push(u); return ok({ model: "gemini-3.5-flash-lite", choices: [{ message: { content: STEPS } }],
    prune_metadata: { receipt_signature: "abcdef0123456789", routed_model: "gemini-3.5-flash-lite" } }); };
  const chain = buildChain({ PRUNE_API_KEY: "k", PRUNE_MODEL: "gemini-3.5-flash-lite", ANTHROPIC_API_KEY: "c" }, "ctx", f);
  assert.deepEqual(chain.map((c) => c[0]), ["prune", "claude"]);
  const r = await runChain(chain);
  assert.equal(r.name, "prune"); assert.equal(r.r.receipt_signature, "abcdef0123456789");
  assert.equal(urls.length, 1); assert.match(urls[0], /prune/);
});

test("provider chain: Prune 429 falls straight through to Claude (one try, no retry)", async () => {
  const urls = [];
  const f = async (u) => { urls.push(u);
    return u.includes("anthropic") ? ok({ model: "claude-haiku-4-5", content: [{ type: "text", text: STEPS }] }) : { ok: false, status: 429 }; };
  const r = await runChain(buildChain({ PRUNE_API_KEY: "k", ANTHROPIC_API_KEY: "c" }, "ctx", f));
  assert.equal(r.name, "claude");
  assert.deepEqual(r.attempts.map((a) => a.outcome), ["prune HTTP 429", "ok"]);
  assert.equal(urls.length, 2);
});

test("provider chain: no keys -> empty chain (rule-based fallback, no provider claimed)", async () => {
  const r = await runChain(buildChain({}, "ctx", async () => { throw new Error("must not call"); }));
  assert.equal(r.name, null);
});

test("provider chain: Prune's Gemini-native reply (candidates/parts) is read, thoughts skipped", async () => {
  const body = { modelVersion: "gemini-3.5-flash-lite", candidates: [{ content: { parts: [
    { text: "thinking...", thought: true }, { text: STEPS, thoughtSignature: "x" }] } }],
    prune_metadata: { receipt_signature: "pzRVl4qb820Dzz", routed_model: null, receipt_model: "gemini-3.5-flash-lite" } };
  assert.equal(replyText(body), STEPS);
  const r = await runChain(buildChain({ PRUNE_API_KEY: "k", PRUNE_MODEL: "gemini-3.5-flash-lite" }, "ctx", async () => ok(body)));
  assert.equal(r.name, "prune"); assert.equal(r.r.model, "gemini-3.5-flash-lite");
  assert.equal(r.r.receipt_signature, "pzRVl4qb820Dzz"); assert.equal(r.r.json.steps.length, 1);
  assert.equal(r.r.routed_model, null); // upstream provider name is not a routed model
  assert.equal(replyText({}), "");
});

test("provider chain: Prune answering 'no steps' asks Claude next; all empty keeps the first empty answer", async () => {
  const f = async (u) => u.includes("anthropic") ? ok({ model: "claude-haiku-4-5", content: [{ type: "text", text: STEPS }] })
    : ok({ model: "gemini-3.5-flash-lite", choices: [{ message: { content: '{"steps":[]}' } }] });
  const r = await runChain(buildChain({ PRUNE_API_KEY: "k", ANTHROPIC_API_KEY: "c" }, "ctx", f));
  assert.equal(r.name, "claude");
  assert.deepEqual(r.attempts.map((a) => a.outcome), ["no steps", "ok"]);
  const g = async () => ok({ choices: [{ message: { content: '{"steps":[]}' } }] });
  const e = await runChain(buildChain({ PRUNE_API_KEY: "k" }, "ctx", g));
  assert.equal(e.name, "prune"); assert.equal(e.r.json.steps.length, 0);
});

test("prune receipt fields: cache_hit, gateway provider and latency are kept from prune_metadata", async () => {
  const body = { model: "gemini-3.5-flash-lite", choices: [{ message: { content: '{"steps":[{"title":"i","command":"npm i"}]}' } }],
    prune_metadata: { cache_hit: true, provider: "gemini", receipt_signature: "sig123", routed_model: "gemini-3.5-flash-lite" } };
  const r = await runChain(buildChain({ PRUNE_API_KEY: "k", PRUNE_MODEL: "gemini-3.5-flash-lite" }, "ctx",
    async () => new Response(JSON.stringify(body), { status: 200 })));
  assert.equal(r.name, "prune");
  assert.equal(r.r.cache_hit, true);
  assert.equal(r.r.gateway_provider, "gemini");
  assert.ok(Number.isFinite(r.r.latency_ms));
});

test("prune: one retry on timeout, none on a 403 block", async () => {
  const ok = { ok: true, status: 200, json: async () => ({ model: "m", choices: [{ message: { content: '{"steps":[{"command":"npm i"}]}' } }] }) };
  let n = 0;
  const f = async () => { if (++n === 1) throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }); return ok; };
  const r = await runChain(buildChain({ PRUNE_API_KEY: "k" }, "ctx", f));
  assert.equal(r.name, "prune"); assert.equal(n, 2);
  let m = 0;
  const g = async () => { m++; return { ok: false, status: 403, text: async () => "<title>Blocked</title>" }; };
  const e = await runChain(buildChain({ PRUNE_API_KEY: "k" }, "ctx", g));
  assert.equal(e.name, null); assert.equal(m, 1);
  let k = 0;
  const h = async () => { k++; throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }); };
  await runChain(buildChain({ PRUNE_API_KEY: "k" }, "ctx", h));
  assert.equal(k, 2); // retried once, then falls through
});
