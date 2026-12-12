// P10: stable plan (cache), "no quickstart" guard, README cd lines kept as working folders.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cacheEntry, reusablePlan, ruleBased, stepsHash } from "../runner/extract.mjs";
import { foldCd, hasCommandLines } from "../runner/cdfold.mjs";

const fx = (n) => readFileSync(new URL(`./fixtures/p10/${n}.README.md`, import.meta.url), "utf8");
const plain = (steps) => steps.map((s) => `${s.cwd}: ${s.command}`);

test("plan cache keeps the provider answer and is reused only when well-formed", () => {
  const won = { name: "prune", r: { json: { steps: [{ command: "npm install", cwd: "." }], prerequisites: ["Node"] }, model: "auto", latency_ms: 9, junk: "x" } };
  const e = cacheEntry(won, { verdict: "complete" }, "h1", "2026-12-12T11:00:00.000Z");
  assert.equal(e.r.junk, undefined);
  assert.deepEqual(reusablePlan(JSON.parse(JSON.stringify(e))).r.json.steps, won.r.json.steps);
  assert.equal(reusablePlan({ ...e, r: { json: { steps: [] } } }), null, "an empty plan is never reused");
  assert.equal(reusablePlan({ ...e, saved_at: "yesterday" }), null);
  assert.equal(reusablePlan(null), null);
  assert.equal(stepsHash([{ kind: "command", command: "a", cwd: "." }]), stepsHash([{ kind: "command", command: "a", cwd: ".", title: "t" }]));
});

test("guard: READMEs from the flipped batch rows have commands, so never no_quickstart", () => {
  for (const n of ["shoaib1m", "gaurav23v", "sayaksengupta"]) assert.ok(hasCommandLines(fx(n)), n);
  assert.ok(!hasCommandLines("# Demo\n\nA web app for farmers. See the video.\n"));
  assert.ok(hasCommandLines("## Run\n\n- `pip install -r requirements.txt`\n"));
});

test("rule-based fallback finds indented plain command lines (Gaurav23V) and cd folding places them", () => {
  const md = fx("gaurav23v");
  const raw = ruleBased(md, "HackOdisha_3.O");
  assert.ok(raw.some((s) => s.command === "npm install"), JSON.stringify(plain(raw)));
  const dirs = new Set(["Client", "Server"]);
  const { steps } = foldCd(raw, md, "HackOdisha_3.O", dirs);
  assert.ok(!steps.some((s) => /^cd\s/.test(s.command)));
  assert.deepEqual(plain(steps).slice(0, 3), ["Client: npm install", "Server: npm install", "Server: node server.js"]);
});

test("Shoaib1M fallback: cd Server / cd ../Client become folders", () => {
  const md = fx("shoaib1m");
  const { steps } = foldCd(ruleBased(md, "hackodishav1"), md, "hackodishav1", new Set(["Server", "Client"]));
  assert.deepEqual(plain(steps), ["Server: npm install", "Server: node index.js", "Client: npm install", "Client: npm run dev"]);
});

test("sayaksengupta: the model dropped `cd client`; npm install still runs in client", () => {
  const md = fx("sayaksengupta");
  const model = [{ title: "Install", command: "npm install", cwd: ".", kind: "command" }];
  const { steps, notes } = foldCd(model, md, "devmeet", new Set(["client", "server", "client/src"]));
  assert.deepEqual(plain(steps), ["client: npm install"]);
  assert.match(notes[0], /inside 'client'/);
  // A plan that kept `cd client` as its own step: the folder rides on the next step, cd step removed.
  const kept = foldCd([{ command: "cd client", cwd: "." }, { command: "npm install", cwd: "." }, { command: "cd server && npm install", cwd: "." }], md, "devmeet", new Set(["client", "server"]));
  assert.deepEqual(plain(kept.steps), ["client: npm install", "server: npm install"]);
});

test("prose folder hint and safety: 'inside the client folder' sets the folder; cd out of the repo is kept as a step", () => {
  const md = "## Setup\n\nInside the client folder run:\n\n```\nnpm install\n```\n";
  assert.deepEqual(plain(foldCd([{ command: "npm install", cwd: "." }], md, "x", new Set(["client"])).steps), ["client: npm install"]);
  assert.deepEqual(plain(foldCd([{ command: "cd /etc", cwd: "." }, { command: "ls", cwd: "." }], "", "x", new Set()).steps), [".: cd /etc", ".: ls"]);
  assert.deepEqual(plain(foldCd([{ command: "cd nope", cwd: "." }], "", "x", new Set(["client"])).steps), [".: cd nope"]);
});

// P10 step 4: "needs secret keys" only for keys with no default that our throwaway DB does not fill.
import { secretsNeeded, serviceEnv, detectServices } from "../runner/services.mjs";
import { coverageGreyReason } from "../src/validate.ts";
test("secrets: localhost DB .env.example is filled by the throwaway DB and is not grey for secrets", () => {
  const env = "DATABASE_URL=postgres://postgres:postgres@localhost:5432/app\nPORT=5000\nNODE_ENV=development\n";
  const dbs = detectServices("", env);
  assert.deepEqual(secretsNeeded(env, serviceEnv(dbs, env)), []);
  const r = coverageGreyReason("cannot execute (database): npm start; needs a .env file", [], dbs);
  assert.doesNotMatch(r, /secret keys/);
  assert.match(r, /^not verified: Prune's coverage check found the plan incomplete/);
});
test("secrets: an empty or placeholder key is named; real defaults are not", () => {
  const env = "OPENAI_API_KEY=\nJWT_SECRET=your_jwt_secret\nMONGO_URI=mongodb://localhost:27017/x\nAPP_NAME=demo\nSTRIPE_KEY=<stripe key>\nPORT=\n";
  const filled = serviceEnv(detectServices("", env), env);
  assert.deepEqual(secretsNeeded(env, filled), ["OPENAI_API_KEY", "JWT_SECRET", "STRIPE_KEY"]);
  assert.match(coverageGreyReason("not complete: set OPENAI_API_KEY", ["OPENAI_API_KEY"], []),
    /^not verified: needs secret keys the README's .env lists with no default \(OPENAI_API_KEY\)/);
  // README shows a secret-like KEY=placeholder line but no .env example
  assert.deepEqual(secretsNeeded("", [], "```\nGEMINI_API_KEY=your_key_here\nPORT=3000\n```"), ["GEMINI_API_KEY"]);
});
test("secrets: a database we could not start is still said; old runs keep the old wording", () => {
  assert.match(coverageGreyReason("cannot execute (database): needs PostgreSQL", [], []), /needs a database the README lists that we could not start/);
  assert.match(coverageGreyReason("not complete: set OPENAI_API_KEY"), /needs a database \/ secret keys the README lists/);
});
