// P19 0: "no run steps found" is grey and never a claim that the README has none, unless no README exists.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { quickstartCheck } from "../runner/extract.mjs";
import { buildFinal } from "../runner/publish.mjs";
import { verdictOf } from "../src/validate.ts";

const card = readFileSync(new URL("../web/assets/card.js", import.meta.url), "utf8");

test("quickstart check: steps found -> true; extraction found nothing -> null (not proven); no README -> false", () => {
  assert.equal(quickstartCheck([{ command: "npm start" }], true), true);
  assert.equal(quickstartCheck([], true), null);
  assert.equal(quickstartCheck([], false), false);
});

test("card: the quickstart badge is never red; 'not found' is grey", () => {
  const line = card.split("\n").find((l) => /run steps|quickstart:/.test(l) && /badge/.test(l));
  assert.ok(line, "badge line present");
  assert.doesNotMatch(line, /"bad"/);
  assert.doesNotMatch(card, /No runnable quickstart commands were found in the README/);
});

test("publish: empty plan says 'no run steps found', never that the README has none", () => {
  const body = buildFinal({ owner: "a", name: "b", sha: "a".repeat(40), steps: [], error: null }, null, {}, null, null);
  assert.equal(body.status, "no_quickstart");
  assert.match(body.error, /no run steps found/i);
  assert.doesNotMatch(body.error, /README has no|were found in the README/);
  assert.notEqual(verdictOf(body).outcome, "readme_problem");
});

test("labels: legend, card and landing use the same grey wording", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const landing = readFileSync(new URL("../web/assets/landing.js", import.meta.url), "utf8");
  assert.match(readme, /\| `no_quickstart` \| grey \*\*No run steps found\*\*/);
  assert.match(card, /word: "No run steps found"/);
  assert.doesNotMatch(landing, /README has no runnable quickstart/);
});
