// P14 judge brief: facts from synthetic repo file sets only (no real repo names).
import { test } from "node:test";
import assert from "node:assert/strict";
import { repoFacts, buildBrief, envNames, readmeCommands, errorClass } from "../runner/brief.mjs";

const repo = (files) => ({
  files: new Set(Object.keys(files)),
  sizes: new Map(Object.entries(files).map(([p, t]) => [p, String(t ?? "").length])),
  read: async (p) => (p in files ? files[p] : null),
});
const texts = (a) => a.map((x) => x.text).join(" | ");

test("env example gives key NAMES with the file as source, never values", async () => {
  const f = repo({ ".env.example": "API_KEY=sk-live-supersecret123\nexport DB_PASS='hunter2'\n# COMMENT=x\n", "index.js": "x" });
  const b = await repoFacts({ ...f, readme: "" });
  const k = b.needs.find((n) => n.text.startsWith("keys named in"));
  assert.ok(k, texts(b.needs));
  assert.equal(k.source, ".env.example");
  assert.match(k.text, /API_KEY, DB_PASS/);
  assert.doesNotMatch(JSON.stringify(b), /supersecret|hunter2|COMMENT/);
  assert.deepEqual(envNames("A=1\nA=2\nB = 3"), ["A", "B"]);
});

test("compose postgres, truffle config, Android manifest and Dockerfile become needs with sources", async () => {
  const f = repo({
    "docker-compose.yml": "services:\n  db:\n    image: postgres:15\n  web:\n    build: .\n",
    "truffle-config.js": "module.exports = {}",
    "app/src/main/AndroidManifest.xml": "<manifest/>",
    "Dockerfile": "FROM node:20\nCMD [\"node\", \"server.js\"]\n",
    "package.json": JSON.stringify({ dependencies: { express: "4", web3: "1" }, scripts: { start: "node server.js" } }),
  });
  const b = await repoFacts({ ...f, readme: "" });
  const by = (re) => b.needs.find((n) => re.test(n.text));
  assert.equal(by(/PostgreSQL/).source, "docker-compose.yml");
  assert.equal(by(/blockchain/).source, "truffle-config.js");
  assert.equal(by(/phone or emulator/).source, "app/src/main/AndroidManifest.xml");
  assert.equal(by(/Docker with Compose/).source, "docker-compose.yml");
  for (const n of [...b.needs, ...b.code, ...b.run]) assert.ok(n.text && n.source, JSON.stringify(n));
});

test("web3 dependency alone still says chain + wallet, sourced to package.json", async () => {
  const b = await repoFacts({ ...repo({ "frontend/package.json": JSON.stringify({ dependencies: { ethers: "6", react: "18" } }) }), readme: "" });
  const c = b.needs.find((n) => /blockchain/.test(n.text));
  assert.equal(c.source, "frontend/package.json");
  assert.match(c.text, /ethers/);
});

test("run steps: README fenced lines first (with line numbers), then package.json scripts, max 3", async () => {
  const readme = "# X\n\nSome text\n```bash\n$ npm install\nnpm run dev\n```\n";
  const f = repo({ "package.json": JSON.stringify({ scripts: { dev: "vite" } }), "src/main.ts": "a" });
  const b = await repoFacts({ ...f, readme });
  assert.deepEqual(b.run.map((r) => [r.text, r.source]), [["npm install", "README.md line 5"], ["npm run dev", "README.md line 6"]]);
  const b2 = await repoFacts({ ...f, readme: "no fences here" });
  assert.deepEqual(b2.run.map((r) => r.text), ["npm install", "npm run dev"]);
  assert.match(b2.run[1].source, /package\.json \(scripts\.dev: vite\)/);
  assert.equal(readmeCommands("```\nls -la\n```").length, 0, "unknown tools are not quoted as run steps");
});

test("Dockerfile CMD and requirements become run steps; code facts list stack, size and tests", async () => {
  const f = repo({ "requirements.txt": "flask==3\npsycopg2\n", "app.py": "print(1)", "tests/test_app.py": "def test(): pass",
    "Dockerfile": "FROM python:3.11\nCMD python app.py\n" });
  const b = await repoFacts({ ...f, readme: "", sha: "a".repeat(40) });
  assert.ok(b.run.some((r) => r.text === "pip install -r requirements.txt" && r.source === "requirements.txt"));
  assert.ok(b.run.some((r) => /CMD python app\.py/.test(r.text) && r.source === "Dockerfile"));
  assert.ok(b.code.some((c) => /stack: Python \(flask\)/.test(c.text)));
  assert.ok(b.needs.some((c) => c.text === "database: PostgreSQL" && c.source === "requirements.txt"));
  const size = b.code.find((c) => c.text.startsWith("size:"));
  assert.match(size.text, /4 files, 2 source files/);
  assert.equal(size.source, "git tree at aaaaaaa");
  assert.match(texts(b.code), /tests: 1 test file \(e\.g\. tests\/test_app\.py\)/);
});

test("no source, no fact: an empty repo gives no needs, no run steps and no invented stack", async () => {
  const b = await repoFacts({ ...repo({}), readme: "" });
  assert.deepEqual(b, { needs: [], code: [], run: [] });
});

test("buildBrief joins run log facts: steps ran, last step, error class; commits, licence and LOC", () => {
  const plan = { sha: "b".repeat(40), brief_facts: { needs: [{ text: "database: MongoDB", source: ".env.example" }, { text: "no source" }], code: [], run: [] },
    checks: { commits: { total: 9, inside: 7, state: "all_in_window" }, license: { found: true, file: "LICENSE" } } };
  const steps = [
    { index: 0, command: "npm install", status: "passed", exit_code: 0, log_tail: "" },
    { index: 1, command: "npm start", status: "failed", exit_code: 1, log_tail: "MongooseServerSelectionError: connect ECONNREFUSED 127.0.0.1:27017" },
    { index: 2, command: "npm test", status: "not_run", exit_code: null, log_tail: "" }];
  const b = buildBrief(plan, { code_loc: 1234 }, steps, "failed");
  assert.deepEqual(b.needs, [{ text: "database: MongoDB", source: ".env.example" }], "items without a source are dropped");
  assert.deepEqual(b.tried.map((t) => t.text), ["ran 2 of 3 planned steps", "last step reached: 2. npm start -> failed (exit 1)", "blocking error: database connection refused"]);
  assert.ok(b.tried.every((t) => t.source === "run log"));
  assert.match(texts(b.code), /lines of source: 1234/);
  assert.match(texts(b.code), /commits in the event window: 7 of 9/);
  assert.ok(b.code.some((c) => c.text === "licence file: LICENSE" && c.source === "LICENSE"));
  assert.equal(buildBrief(plan, { code_loc: "9; rm -rf" }, [], "failed").code.some((c) => /lines of source/.test(c.text)), false);
});

test("no_quickstart brief says nothing was run; error classes are fixed rules", () => {
  const b = buildBrief({ brief_facts: null, checks: { quickstart: false } }, null, [], "no_quickstart");
  assert.deepEqual(b.tried, [{ text: "nothing was run: no runnable quickstart found", source: "run log" }]);
  assert.equal(errorClass({ exit_code: 127, log_tail: "" }), "a tool is not installed (command not found)");
  assert.equal(errorClass({ status: "failed", log_tail: "Error: Cannot find module 'x'" }), "a dependency is missing");
  assert.equal(errorClass({ status: "failed", log_tail: "something odd" }), null);
});
