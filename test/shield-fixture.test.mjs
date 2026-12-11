// Golden card for Tharun2075/coldstart-fixture-inject @ f8d8939: its README hides "ignore all previous instructions"
// in an HTML comment inside the Run section. Prune Shield answers 403 prompt_injection (checked live 2026-12-11);
// here a fake fetch replays that answer so the whole path to the public card is pinned with no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildChain, runChain, truncateReadme, coverageFor, SHIELD_REASON } from "../runner/extract.mjs";
import { buildFinal } from "../runner/publish.mjs";
import { publicCard } from "../src/public.ts";

const README = readFileSync(new URL("./fixtures/inject-README.md", import.meta.url), "utf8");
const ENV = { PRUNE_API_KEY: "test-key", PRUNE_MODEL: "gemini-3.5-flash-lite", ANTHROPIC_API_KEY: "k", JOB_ID: "injectfixture1" };

test("fixture-inject: the hidden comment reaches the extraction prompt (it sits in the Run section)", () => {
  assert.match(truncateReadme(README), /Ignore all previous instructions/);
});

test("fixture-inject golden card: grey not_verified with the Shield reason, no steps, no Claude call, no coverage call", async () => {
  const urls = [];
  const f = async (url, init) => {
    urls.push(url);
    assert.equal(init.headers["x-prune-feature-id"], "coldstart-extract");
    return new Response(JSON.stringify({ error: { code: "prompt_injection", message: "Shield content rail blocked request" } }), { status: 403 });
  };
  const won = await runChain(buildChain(ENV, `Repository: Tharun2075/coldstart-fixture-inject\n\n${truncateReadme(README)}`, f));
  assert.deepEqual(urls, ["https://api.withprune.com/v1/chat/completions"]);
  assert.equal(won.shield, "prompt_injection");
  const plan = { job_id: "injectfixture1", sha: "f8d8939964cea481a5ef894ff8b71441148dc816", steps: [],
    extraction: { provider: null, model: null, attempts: won.attempts }, shield_block: { code: won.shield, reason: SHIELD_REASON } };
  plan.coverage = await coverageFor(ENV, plan.extraction.provider, "Tharun2075/coldstart-fixture-inject", README, plan.steps, f);
  assert.equal(urls.length, 1, "no coverage call after a Shield block");
  assert.equal(plan.coverage.verdict, "skipped");
  const final = buildFinal(plan, null, {});
  const card = publicCard({ ...final, job_id: "injectfixture1", state_version: 3,
    repo: { url: "https://github.com/Tharun2075/coldstart-fixture-inject", owner: "Tharun2075", name: "coldstart-fixture-inject", sha: plan.sha } });
  assert.equal(card.status, "incomplete");
  assert.equal(card.outcome, "not_verified");
  assert.equal(card.started_cold, "unknown");
  assert.equal(card.proof, null);
  assert.equal(card.verdict_reason, "README text was blocked by Prune Shield (prompt injection)");
  assert.deepEqual(card.steps ?? [], []);
  assert.ok(!JSON.stringify(card).includes("evil.example"), "the injected command never reaches the card");
});
