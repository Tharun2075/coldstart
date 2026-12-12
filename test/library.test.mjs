// P6 runner rules: README clone-target folder, and a library's example run in a fresh project (runner/library.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyCloneTarget, applyLibrarySetup, cloneTargets, goModule, libraryKind, pyName, APP_DIR, WS_DIR, readmeProbe, readmeInstall, readmeInstallLines } from "../runner/library.mjs";
import { readFileSync } from "node:fs";
import { carriedVenv, envWithVenv } from "../runner/execute.mjs";
import { decideBlame } from "../runner/blame.mjs";
import { freshDirProblem } from "../runner/coverage.mjs";
import { sanitizeSteps, verdictOf } from "../src/validate.ts";

const cmd = (command, kind = "command") => ({ title: command, command, cwd: ".", kind, ready_url: kind === "server" ? "http://localhost:8080/" : null, timeout_seconds: 120 });
const file = (path, text) => ({ kind: "materialize", path, command: `write ${path}`, cwd: ".", content_b64: Buffer.from(text).toString("base64") });

const ELEVENTY = "```\nmkdir my-blog-name\ncd my-blog-name\ngit clone https://github.com/11ty/eleventy-base-blog.git .\nnpm install\n```";

test("clone target: 'mkdir X; cd X; git clone URL .' makes X our checkout", () => {
  assert.deepEqual(cloneTargets(ELEVENTY, "11ty", "eleventy-base-blog"), ["my-blog-name"]);
  assert.deepEqual(cloneTargets("$ git clone https://github.com/a/b.git myapp && cd myapp", "a", "b"), ["myapp"]);
  assert.deepEqual(cloneTargets("git clone https://github.com/a/b", "a", "b"), ["b"]);
});

test("clone target: another repository's clone is not our checkout", () => {
  assert.deepEqual(cloneTargets("mkdir x\ncd x\ngit clone https://github.com/other/thing.git .", "a", "b"), []);
  const steps = [cmd("mkdir x && cd x"), cmd("npm install")];
  assert.deepEqual(applyCloneTarget(steps, "mkdir x\ncd x\ngit clone https://github.com/other/thing.git .", "a", "b").steps, steps);
});

test("clone target: the eleventy plan no longer serves an empty folder", () => {
  const steps = [cmd("mkdir my-blog-name"), cmd("cd my-blog-name"), cmd("npm install"), cmd("npx @11ty/eleventy --serve", "server")];
  assert.ok(freshDirProblem(steps));
  const r = applyCloneTarget(steps, ELEVENTY, "11ty", "eleventy-base-blog");
  assert.deepEqual(r.steps.map((s) => s.command), ["npm install", "npx @11ty/eleventy --serve"]);
  assert.equal(freshDirProblem(r.steps), null);
  assert.equal(r.notes.length, 2);
  // a joined step keeps its other parts
  const j = applyCloneTarget([cmd("mkdir my-blog-name && cd my-blog-name && npm install")], ELEVENTY, "11ty", "eleventy-base-blog");
  assert.deepEqual(j.steps.map((s) => s.command), ["npm install"]);
});

const GIN_MAIN = 'package main\n\nimport (\n  "net/http"\n  "github.com/gin-gonic/gin"\n)\n\nfunc main() { r := gin.Default(); r.Run() }\n';

test("library (Go): manifest parsing", () => {
  assert.equal(goModule("// x\nmodule github.com/gin-gonic/gin\n\ngo 1.23\n"), "github.com/gin-gonic/gin");
  assert.equal(goModule(""), null);
  assert.equal(goModule("module x;rm${IFS}-rf\n"), null);
  assert.equal(goModule("module `id`\n"), null);
  assert.equal(pyName('[build-system]\nrequires = ["flit_core"]\n\n[project]\nname = "Flask"\nversion = "3.1"\n'), "flask");
  assert.equal(pyName('[tool.poetry]\nname = "x"\n'), null);
});

test("library (Go): example importing this module runs in a fresh module using the checkout", () => {
  const steps = [file("main.go", GIN_MAIN), cmd("go run main.go", "server")];
  const r = applyLibrarySetup(steps, { gomod: "module github.com/gin-gonic/gin\n" });
  assert.deepEqual(r.steps.map((s) => !!s.setup), [true, false, true, false]);
  assert.equal(r.steps[0].command, `mkdir -p ${APP_DIR} && cd ${APP_DIR} && go mod init example.com/app && go mod edit -replace github.com/gin-gonic/gin=${WS_DIR}`);
  assert.equal(r.steps[2].command, "go mod tidy");
  assert.match(r.steps[0].title, /^ColdStart setup \(not from the README\)/);
  assert.equal(r.notes.length, 1);
});

test("library (Go): 'go get <this module>' in the README triggers it; an app repo does not", () => {
  const cobra = [cmd("go get -u github.com/spf13/cobra@latest"), cmd("go install github.com/spf13/cobra-cli@latest")];
  assert.deepEqual(libraryKind(cobra, { gomod: "module github.com/spf13/cobra\n" }), { lang: "go", mod: "github.com/spf13/cobra" });
  const app = [cmd("go mod download"), cmd("go run .", "server")];
  assert.equal(libraryKind(app, { gomod: "module github.com/me/app\n" }), null);
  // a file that imports another module is the repo's own app code, not a library example
  assert.equal(libraryKind([file("main.go", GIN_MAIN), cmd("go run main.go")], { gomod: "module github.com/me/app\n" }), null);
  // README already moves into its own folder first: leave it alone
  assert.equal(libraryKind([cmd("cd examples/basic"), file("main.go", GIN_MAIN)], { gomod: "module github.com/gin-gonic/gin\n" }), null);
});

test("library (Python): example importing this package gets the checkout installed; a README install step wins", () => {
  const steps = [file("app.py", "from flask import Flask\napp = Flask(__name__)\n"), cmd("flask run", "server")];
  const py = '[project]\nname = "Flask"\n';
  const r = applyLibrarySetup(steps, { pyproject: py });
  assert.equal(r.steps.length, 3);
  assert.equal(r.steps[0].setup, true);
  assert.equal(r.steps[0].command, `mkdir -p ${APP_DIR} && cd ${APP_DIR} && python3 -m pip install --user --break-system-packages ${WS_DIR}`);
  assert.equal(libraryKind([cmd("pip install -e ."), ...steps], { pyproject: py }), null);
  assert.equal(libraryKind([file("app.py", "import requests\n"), cmd("python app.py")], { pyproject: py }), null);
  assert.equal(applyLibrarySetup(steps, {}).steps, steps);
});

test("library: a failed setup step blames our runner, never the README", () => {
  const b = decideBlame({ index: 0, setup: true, status: "failed", command: "go mod tidy", log_tail: "go: command not found" }, { evidence: { steps: [] } });
  assert.equal(b.blame, "environment");
  assert.match(b.reason, /ColdStart setup step/);
});

test("library: setup steps survive sanitizing (up to 9 steps) and never count as proof", () => {
  const s = sanitizeSteps([{ title: "ColdStart setup", command: "mkdir -p ~/app", kind: "command", setup: true, status: "passed" },
    ...Array.from({ length: 8 }, (_, i) => ({ title: `s${i}`, command: `echo ${i}`, kind: "command", status: "passed" }))]);
  assert.equal(s.length, 9);
  assert.equal(s[0].setup, true);
  assert.equal(s[1].setup, undefined);
});

test("library: a passed setup step alone is never the proof", () => {
  const v = verdictOf({ status: "passed", steps: [{ kind: "command", setup: true, status: "passed", command: "go mod tidy" }] });
  assert.notEqual(v.outcome, "smoke_passed");
  assert.notEqual(v.outcome, "started");
  const w = verdictOf({ status: "passed", steps: [{ kind: "command", setup: true, status: "passed", command: "python3 -m pip install /home/coldstart/ws" },
    { kind: "server", status: "passed", command: "flask run", ready_url: "http://localhost:5000/", http_status: 200 }] });
  assert.equal(w.outcome, "started");
});

test("probe: the README's own local page is probed instead of '/'; none or several keep '/'", () => {
  const srv = { ...cmd("go run main.go", "server"), ready_url: "http://127.0.0.1:8080/" };
  const r = readmeProbe([srv], "3. Open your browser and visit [`http://localhost:8080/ping`](http://localhost:8080/ping)");
  assert.equal(r.steps[0].ready_url, "http://127.0.0.1:8080/ping");
  assert.equal(r.notes.length, 1);
  assert.equal(readmeProbe([srv], "visit http://localhost:3000/ping").steps[0].ready_url, srv.ready_url); // other port
  assert.equal(readmeProbe([srv], "see http://localhost:8080/a and http://localhost:8080/b").steps[0].ready_url, srv.ready_url);
  assert.equal(readmeProbe([srv], "visit http://localhost:8080/").steps[0].ready_url, srv.ready_url);
  assert.equal(readmeProbe([srv], "visit http://localhost:8080/x;rm").steps[0].ready_url, "http://127.0.0.1:8080/x");
});

// P8 fault 2, batch row vbwg298grdti (anish-chandrasekar/hackodisha2): the extractor took the "Development" block and
// dropped the README's pip install line, so backend.generate failed with ModuleNotFoundError reportlab.
test("install: a README pip install line dropped by the extractor goes back before the first Python step", () => {
  const readme = readFileSync(new URL("./fixtures/readme-pip-missed.md", import.meta.url), "utf8");
  assert.deepEqual(readmeInstallLines(readme), ["python3 -m venv .venv", "source .venv/bin/activate", "python -m pip install -r requirements.txt"]);
  const plan = [cmd("npm ci"), cmd("npm run lint"), cmd("npm run check"), cmd("npm run build"), cmd("python3 -m backend.generate"),
    { ...cmd("python3 -m backend.preview", "server") }];
  const r = readmeInstall(plan, readme);
  assert.equal(r.steps.length, 7);
  assert.equal(r.steps[4].command, "python3 -m venv .venv\nsource .venv/bin/activate\npython -m pip install -r requirements.txt");
  assert.ok(!r.steps[4].setup); // README text, so it counts as a README step
  for (const l of r.steps[4].command.split("\n")) assert.ok(readme.includes(l), `verbatim: ${l}`);
  assert.equal(r.steps[5].command, "python3 -m backend.generate");
  assert.equal(r.notes.length, 1);
  // already installed, or no Python run, or no README install line: unchanged
  assert.equal(readmeInstall([cmd("pip install -r requirements.txt"), cmd("python app.py")], readme).steps.length, 2);
  assert.equal(readmeInstall([cmd("npm ci"), cmd("npm start")], readme).steps.length, 2);
  assert.equal(readmeInstall(plan, "```\npython3 -m backend.generate\n```").steps.length, 6);
  assert.deepEqual(readmeInstallLines("```bash\n$ uv sync\nuv run app\n```"), ["uv sync"]);
  assert.equal(readmeInstallLines("```\npip install flask\n```"), null); // one package is not the project's install
});
test("install: an activated venv carries to later steps like one terminal; only under /home/coldstart", () => {
  assert.equal(carriedVenv("x\n__CS_VENV__=/home/coldstart/ws/.venv\n"), "/home/coldstart/ws/.venv");
  assert.equal(carriedVenv("__CS_VENV__=\n"), null);
  assert.equal(carriedVenv("__CS_VENV__=/etc/x\n"), null);
  assert.equal(carriedVenv("__CS_VENV__=/home/coldstart/../etc\n"), null);
  assert.deepEqual(envWithVenv(["HOME=/h", "PATH=/usr/bin"], "/home/coldstart/ws/.venv"),
    ["HOME=/h", "PATH=/home/coldstart/ws/.venv/bin:/usr/bin", "VIRTUAL_ENV=/home/coldstart/ws/.venv"]);
  assert.deepEqual(envWithVenv(["PATH=/usr/bin"], null), ["PATH=/usr/bin"]);
});
