// P18 fix 4: one time budget. The runner, the server expiry, the workflow limits and the card agree.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const minutes = (src, re) => { const m = src.match(re); assert.ok(m, `no match for ${re}`); return Number(m[1]); };

test("runner budget, workflow job limits and server expiry agree", () => {
  const runner = minutes(read("runner/execute.mjs"), /JOB_BUDGET_MS = (\d+) \* 60 \* 1000/);
  const server = minutes(read("src/store.ts"), /JOB_TIMEOUT_MS = (\d+) \* 60 \* 1000/);
  const yml = read(".github/workflows/coldstart-run.yml");
  const job = (name) => minutes(yml.slice(yml.indexOf(`\n  ${name}:`)), /timeout-minutes: (\d+)/);
  const [extract, execute, publish] = [job("extract"), job("execute"), job("publish")];
  assert.ok(runner < execute, "runner budget must end before the execute job is killed");
  assert.ok(server > extract + execute + publish, "server must not expire a job the pipeline can still finish");
});

test("the card and the expiry message state the same budget", () => {
  const runner = minutes(read("runner/execute.mjs"), /JOB_BUDGET_MS = (\d+) \* 60 \* 1000/);
  const server = minutes(read("src/store.ts"), /JOB_TIMEOUT_MS = (\d+) \* 60 \* 1000/);
  assert.match(read("web/assets/card.js"), new RegExp(`RUN_BUDGET_TEXT = "${runner} minutes`));
  assert.match(read("src/store.ts"), new RegExp(`within ${server} minutes`));
  assert.match(read("web/security.html"), new RegExp(`longer than ${runner} minutes`));
});
