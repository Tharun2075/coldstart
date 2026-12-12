// Failure blame rules (runner/blame.mjs) and the carried working directory (runner/execute.mjs).
// Logs below are the real first lines from the P2 gallery runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decideBlame, missingTool, namedIn, prerequisitesText, createHints } from "../runner/blame.mjs";
import { carriedCwd, guardCd } from "../runner/execute.mjs";
import { buildFinal } from "../runner/publish.mjs";

const fail = (command, exit_code, log_tail, status = "failed") => ({ command, exit_code, log_tail, status });

test("missing tool name from bash, sh, make and env messages", () => {
  assert.equal(missingTool("/bin/bash: line 1: flask: command not found"), "flask");
  assert.equal(missingTool("sh: 1: vite: not found"), "vite");
  assert.equal(missingTool("uv sync --frozen\nmake: uv: No such file or directory\nmake: *** [Makefile:14: sync] Error 127"), "uv");
  assert.equal(missingTool("/usr/bin/env: 'deno': No such file or directory".replace("/usr/bin/", "")), "deno");
  assert.equal(missingTool("all good"), null);
});

test("exit 127 for a tool that is not installed and not a prerequisite blames the README", () => {
  const b = decideBlame(fail("flask run", 127, "/bin/bash: line 1: flask: command not found"), { prereqs: "" });
  assert.equal(b.blame, "readme");
  assert.match(b.reason, /flask is never installed/);
});

test("exit 127 for a tool named in the README prerequisites is a prerequisite", () => {
  const prereqs = prerequisitesText("# App\n## Prerequisites\n- Deno 2\n- Node 20\n## Usage\nrun it");
  const b = decideBlame(fail("deno task dev", 127, "/bin/bash: line 1: deno: command not found"), { prereqs });
  assert.deepEqual(b, { blame: "prerequisite", reason: "needs deno, listed in README prerequisites" });
});

test("a baseline tool that is missing is our runner's fault, never the README's", () => {
  for (const [cmd, log] of [["pnpm install", "/bin/bash: line 1: pnpm: command not found"],
    ["bun install", "/bin/bash: line 1: bun: command not found"],
    ["make install", "make: uv: No such file or directory\nmake: *** [Makefile:14: sync] Error 127"]]) {
    assert.equal(decideBlame(fail(cmd, 127, log), { prereqs: "requires bun and uv" }).blame, "environment", cmd);
  }
});

test("network, registry, Docker daemon and our time limit are environment", () => {
  assert.equal(decideBlame(fail("npm install", 1, "npm error code ETIMEDOUT")).blame, "environment");
  assert.equal(decideBlame(fail("go get x", 1, "dial tcp: lookup proxy.golang.org: Temporary failure in name resolution")).blame, "environment");
  assert.equal(decideBlame(fail("docker compose up --build", 1,
    "unable to get image 'redis:8.10.3-trixie': permission denied while trying to connect to the docker API at unix:///var/run/docker.sock")).blame, "environment");
  assert.equal(decideBlame(fail("npm run dev", null, "", "timed_out")).blame, "environment");
});

test("running a library's own install step inside the library is our fault", () => {
  assert.equal(decideBlame(fail("go get -u github.com/spf13/cobra@latest", 1,
    "go: package github.com/spf13/cobra is in the main module, so can't request version latest")).blame, "environment");
  assert.equal(decideBlame(fail("npx serve", 127, "npm warn Unknown project config"), { repoName: "serve" }).blame, "environment");
  assert.equal(decideBlame(fail("npx vite", 127, "npm warn x"), { repoName: "serve" }).blame, "readme");
});

test("an ordinary failing README command blames the README", () => {
  const b = decideBlame(fail("npm install", 1, "npm error Could not resolve dependency:\nnpm error peer webpack@\"^4.1.0\" from vue-loader@15.5.1"));
  assert.equal(b.blame, "readme");
  assert.match(b.reason, /old dependency versions/);
  assert.match(decideBlame(fail("pnpm install", 1, "Error: ERR_PNPM_IGNORED_BUILDS")).reason, /pins no pnpm version/);
});

test("namedIn matches whole words only", () => {
  assert.ok(namedIn("You need Docker and Go 1.22", "docker"));
  assert.ok(namedIn("Install Python 3.11+", "python3"));
  assert.ok(!namedIn("gopher tools", "go"));
});

test("publish puts blame and reason on first_failure; the model hint is only a note", () => {
  const plan = { name: "flask", sha: "a".repeat(40), prereqs: "", prereq_hint: "Extractor read these README prerequisites: flask",
    steps: [{ title: "run", command: "flask run", cwd: ".", kind: "server", ready_url: "http://127.0.0.1:5000/" }] };
  const result = { machine: "Ubuntu 24.04 + Node 24", steps: [{ status: "failed", exit_code: 127, log_tail: "/bin/bash: line 1: flask: command not found" }] };
  const f = buildFinal(plan, result);
  assert.equal(f.first_failure.blame, "readme");
  assert.equal(f.first_failure.blame_note, plan.prereq_hint);
  assert.equal(f.machine, "Ubuntu 24.04 + Node 24");
});

test("cd carries over between steps, only inside our areas", () => {
  assert.equal(carriedCwd("x\n__CS_CWD__=/home/coldstart/ws/my-app\n", "/home/coldstart/ws"), "/home/coldstart/ws/my-app");
  assert.equal(carriedCwd("__CS_CWD__=/tmp/foo", "/home/coldstart/ws"), "/tmp/foo");
  assert.equal(carriedCwd("__CS_CWD__=/etc", "/home/coldstart/ws"), "/home/coldstart/ws");
  assert.equal(carriedCwd("__CS_CWD__=/home/coldstart/../runner", "/home/coldstart/ws"), "/home/coldstart/ws");
  assert.equal(carriedCwd("no marker (step killed)", "/home/coldstart/ws/a"), "/home/coldstart/ws/a");
});

test("blame: an interactive scaffold prompt with no terminal is our runner's fault", () => {
  const b = decideBlame({ command: "bun create bhvr@latest my-app", status: "failed", exit_code: 1, log_tail: " ERROR  Project creation cancelled." });
  assert.equal(b.blame, "environment");
});

test("blame: running example code the README says to save first is ours; a missing file the README never mentions is the README's", () => {
  const md = "1. Save the code above as `main.go`\n2. Run the application:\n   go run main.go";
  const hints = createHints(md, ["go run main.go"]);
  assert.deepEqual(hints, ["main.go"]);
  const step = { command: "go run main.go", status: "failed", exit_code: 1, log_tail: "stat main.go: no such file or directory" };
  assert.equal(decideBlame(step, { createHints: hints }).blame, "environment");
  assert.equal(decideBlame(step, { createHints: createHints("Run: go run main.go", ["go run main.go"]) }).blame, "readme");
});

test("ModuleNotFoundError is a README fault, not a network fault (ENOTFOUND needs a word boundary)", () => {
  const log = "Traceback (most recent call last):\n  File \"~/ws/app.py\", line 1, in <module>\n    import jieba\nModuleNotFoundError: No module named 'jieba'\n";
  const b = decideBlame(fail("python app.py", 1, log), { prereqs: "" });
  assert.equal(b.blame, "readme");
  assert.doesNotMatch(b.reason, /network/);
  const n = decideBlame(fail("npm install", 1, "npm error code ENOTFOUND\nnpm error getaddrinfo ENOTFOUND registry.npmjs.org"), { prereqs: "" });
  assert.equal(n.blame, "environment");
});

test("multi-line step: a failed 'cd X' line stops the step instead of running the rest in the wrong folder (P6)", () => {
  assert.equal(guardCd("cd Server\nnpm install"), "cd Server || exit $?\nnpm install");
  assert.equal(guardCd("cd Server"), "cd Server"); // single line: its own exit code already decides
  assert.equal(guardCd("cd x || mkdir x\nls"), "cd x || mkdir x\nls");
  assert.equal(guardCd("cd a && npm i\ncd $(pwd)/b\nnpm t"), "cd a && npm i\ncd $(pwd)/b\nnpm t");
});

// P8: a dev server's ready line moves the probe to the port it names and extends the wait; it never passes alone.
import { readySignal, portVariants, serverDeadline, READY_GRACE_MS } from "../runner/execute.mjs";
const NEXT_LOG = "\n> voice-prep-ai@0.1.0 dev\n> next dev\n\n   ▲ Next.js 15.4.6\n   - Local:        http://localhost:3000\n   - Network:      http://10.1.0.71:3000\n\n ✓ Starting...\n ✓ Ready in 817ms\n";
test("probe: Next.js ready line names port 3000 (batch row rzutcbd8rdti, guessed 5173)", () => {
  assert.deepEqual(readySignal(NEXT_LOG), { ready: true, port: 3000 });
  assert.deepEqual(readySignal("\x1b[32m  ➜  Local:   http://127.0.0.1:5174/\x1b[0m"), { ready: true, port: 5174 });
  assert.deepEqual(readySignal("Server listening on port 8000"), { ready: true, port: 8000 });
  assert.deepEqual(readySignal("app listening on 0.0.0.0:4000"), { ready: true, port: 4000 });
  assert.deepEqual(readySignal(" ✓ Ready in 2s"), { ready: true, port: null });
  assert.deepEqual(readySignal("compiling...\nNetwork: http://10.1.0.71:3000"), { ready: false, port: null });
  assert.deepEqual(portVariants("http://127.0.0.1:5173/", 3000), ["http://127.0.0.1:3000/", "http://localhost:3000/", "http://[::1]:3000/"]);
});
test("probe: a ready line only extends the deadline by 60 s, capped by the job budget", () => {
  assert.equal(serverDeadline(0, 120000, null, 480000), 120000); // no ready line: plain step limit
  assert.equal(serverDeadline(0, 120000, 100000, 480000), 100000 + READY_GRACE_MS); // seen late: 60 s more
  assert.equal(serverDeadline(0, 120000, 5000, 480000), 120000); // seen early: never shorter than the step limit
  assert.equal(serverDeadline(0, 120000, 100000, 130000), 130000); // never past the job budget
});
