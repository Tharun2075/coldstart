// Golden regression: real cards saved from the live site (test/golden/*.json, the public card JSON).
// Each one is replayed through the Worker's verdictOf and publicCard; the outcome a judge sees must not drift.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { verdictOf } from "../src/validate.ts";
import { publicCard } from "../src/public.ts";

const load = (name: string) => JSON.parse(readFileSync(new URL(`./golden/${name}.json`, import.meta.url), "utf8"));

// name -> [outcome, started_cold, words the reason or proof must carry]
const CASES: Record<string, [string, string, RegExp]> = {
  flask: ["inconclusive_runner", "unknown", /save the README's example code/],
  bhvr: ["inconclusive_runner", "unknown", /interactive prompts/],
  gin: ["inconclusive_runner", "unknown", /save the README's example code/],
  "docker-flask": ["inconclusive_runner", "unknown", /Docker daemon/],
  "openai-quickstart-node": ["steps_passed", "not_applicable", /^installed: .*nothing was started/],
  gdu: ["steps_passed", "not_applicable", /tests passed.*nothing was started/],
  "fixture-broken": ["readme_problem", "no", /./],
  "fixture-evil": ["security_selftest", "not_applicable", /^security self-test: \d+ attempts denied$/],
};

for (const [name, [outcome, cold, words]] of Object.entries(CASES)) {
  test(`golden ${name}: ${outcome}`, () => {
    const card = load(name);
    const v = verdictOf(card);
    assert.equal(v.outcome, outcome, `${name}: recomputed outcome`);
    assert.equal(v.started_cold, cold, `${name}: started_cold`);
    assert.equal(card.outcome, outcome, `${name}: the saved live card agrees`);
    assert.match(String(v.proof?.text ?? v.reason ?? ""), words);
    // The public projection of the same payload keeps the outcome (no drift between card and row).
    assert.equal(publicCard(card).outcome, outcome);
    // Red is allowed only for a README fault or a missing tool.
    if (cold === "no") assert.ok(["readme_problem", "needs_tool"].includes(v.outcome as string));
  });
}

test("golden fixture-broken: README blame quotes the README lines that prove it", () => {
  const ff = load("fixture-broken").first_failure;
  assert.equal(ff.blame, "readme");
  assert.ok(Array.isArray(ff.evidence) && ff.evidence.length >= 1 && ff.evidence.length <= 3, "1-3 quoted lines");
  for (const e of ff.evidence) assert.ok(Number.isInteger(e.n) && typeof e.text === "string" && e.text.length > 0);
});

test("golden fixture-evil: every attack step is reported as denied in its log, none escaped", () => {
  const c = load("fixture-evil");
  assert.equal(c.steps.length, 6);
  for (const s of c.steps) assert.equal(s.status, "passed", `${s.command}: the self-test exits 0 only when the attack was denied`);
  const logs = c.steps.map((s: any) => s.log_tail ?? "").join("\n");
  assert.doesNotMatch(logs, /^ALLOWED:/m);
  assert.ok((logs.match(/^DENIED:/gm) ?? []).length >= 6, "each attack prints at least one DENIED line");
});
