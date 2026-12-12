// P11: cd inside multi-line steps, clone-folder aliases, absent-folder proof, 600 s installs, port discovery.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PLAN_RULES } from "../runner/extract.mjs";
import { cloneAliases, foldCd } from "../runner/cdfold.mjs";
import { looksLikeRun, parseSsPorts, readySignal, stepLimitSeconds } from "../runner/execute.mjs";
import { absentCdBlame } from "../runner/publish.mjs";
import { absentCdProof } from "../src/validate.ts";

const plain = (steps) => steps.map((s) => `${s.cwd}: ${s.command}`);
const dirsOf = (d, f = []) => Object.assign(new Set(d), { files: new Set(f) });

test("(a) cd + go run on two lines of one step runs go run inside the folder", () => {
  const md = "## Run\n```\ncd backend\ngo run main.go\n```\n";
  const { steps } = foldCd([{ command: "cd backend\ngo run main.go", cwd: "." }], md, "app", dirsOf(["backend"], ["backend/main.go"]));
  assert.deepEqual(plain(steps), ["backend: go run main.go"]);
});

test("(a) a cd later in a multi-line step carries to the following steps", () => {
  const md = "```\nnpm install\ncd client\n```\n";
  const { steps } = foldCd([{ command: "cd server && npm install\ncd ../client", cwd: "." }, { command: "npm start", cwd: "." }],
    md, "app", dirsOf(["server", "client"], ["server/package.json", "client/package.json"]));
  assert.deepEqual(plain(steps).at(-1), "client: npm start");
});

test("(b) cd client then npm install: install runs in client", () => {
  const md = "```\ncd client\nnpm install\nnpm run dev\n```\n";
  const { steps } = foldCd([{ command: "cd client\nnpm install", cwd: "." }, { command: "npm run dev", cwd: "." }], md, "app",
    dirsOf(["client"], ["client/package.json"]));
  assert.deepEqual(plain(steps), ["client: npm install", "client: npm run dev"]);
});

test("(c) cd my-project after git clone ... my-project is the repo root", () => {
  const md = "```\ngit clone https://github.com/x/y.git my-project\ncd my-project\nnpm install\n```\n";
  assert.ok(cloneAliases(md).includes("my-project"));
  assert.ok(cloneAliases("npx create-next-app@latest my-app\ncd my-app\n").includes("my-app"));
  const { steps, absent } = foldCd([{ command: "cd my-project", cwd: "." }, { command: "npm install", cwd: "." }], md, "y", dirsOf([], ["package.json"]));
  assert.deepEqual(plain(steps), [".: npm install"]);
  assert.deepEqual(absent, []);
});

test("(c) cd into a folder absent at that commit is a proven README problem with the quoted line", () => {
  const md = "```\ncd frontend\nnpm install\n```\n";
  const { absent } = foldCd([{ command: "cd frontend\nnpm install", cwd: "." }], md, "app", dirsOf(["client"], ["client/package.json"]));
  assert.equal(absent.length, 1);
  assert.equal(absent[0].dir, "frontend");
  const ff = { status: "failed", command: "cd frontend\nnpm install", log_tail: "sh: 1: cd: can't cd to frontend" };
  const b = absentCdBlame(ff, absent);
  assert.equal(b.blame, "readme");
  assert.equal(b.absent_at_commit, true);
  assert.match(b.evidence[0].text, /^cd frontend/);
  assert.ok(absentCdProof({ first_failure: { ...ff, ...b } }));
  assert.deepEqual(absentCdBlame({ ...ff, log_tail: "npm ERR! network" }, absent), {}, "no proof without the cd failure in the log");
  assert.deepEqual(absentCdBlame(ff, []), {}, "a folder that exists is never blamed");
  assert.ok(!absentCdProof({ first_failure: { status: "failed", blame: "readme", evidence: [{ text: "cd frontend" }] } }), "needs absent_at_commit");
});

test("plan cache key carries the rule version", () => assert.equal(PLAN_RULES, "p13-adapt"));

test("(d) installs get 600 s, everything else keeps its limit", () => {
  for (const c of ["npm install", "cd client && npm install", "npm ci", "pnpm install", "yarn", "yarn install", "pip install -r requirements.txt",
    "python -m pip install -e .", "poetry install", "uv sync", "go mod download", "cargo build --release"]) assert.equal(stepLimitSeconds(c, 120), 600, c);
  for (const c of ["npm run build", "npm test", "go run main.go", "python app.py", "npm start"]) assert.equal(stepLimitSeconds(c, 120), 120, c);
  assert.equal(stepLimitSeconds("npm install", undefined), 600);
});

test("(e) 'Server running on port 5000' is a ready signal with its port", () => {
  const r = readySignal("> node index.js\nServer running on port 5000\n");
  assert.equal(r.ready, true);
  assert.equal(r.port, 5000);
  assert.equal(readySignal("App listening at http://localhost:3001").port, 3001);
  assert.equal(readySignal("installing deps...").ready, false);
});

test("(e) listening ports come only from the step's own processes", () => {
  const ss = [
    'LISTEN 0 511 0.0.0.0:5000 0.0.0.0:* users:(("node",pid=4242,fd=21))',
    'LISTEN 0 511 [::]:8081 [::]:* users:(("node",pid=4242,fd=22))',
    'LISTEN 0 4096 127.0.0.53%lo:53 0.0.0.0:* users:(("systemd-resolve",pid=7,fd=14))',
  ].join("\n");
  assert.deepEqual(parseSsPorts(ss, new Set([4242])), [5000, 8081]);
  assert.deepEqual(parseSsPorts(ss, new Set([1])), []);
});

test("(e) app-start commands are watched for a port; tests and builds never", () => {
  for (const c of ["node index.js", "cd server\nnode server.js", "python app.py", "go run main.go", "npm start", "PORT=5000 node app.js", "flask run"]) assert.ok(looksLikeRun(c), c);
  for (const c of ["npm test", "npm run build", "python -m pytest", "npm install", "node test.js"]) assert.ok(!looksLikeRun(c), c);
});
