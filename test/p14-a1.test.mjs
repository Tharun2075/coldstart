// P14 A1 fixes: synthetic fixtures only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirAfter, implicitInstall, pinnedPnpm, retryFor } from "../runner/adapt.mjs";
import { npmLogCmd, packageManagerOf } from "../runner/execute.mjs";

const run = (command, cwd = ".") => ({ title: command, command, cwd, kind: "server", ready_url: "http://127.0.0.1:3000/" });
const cmd = (command, cwd = ".") => ({ title: command, command, cwd });

test("fix1: install lands after an earlier cd step, in the folder the shell is in", () => {
  const files = new Set(["README.md", "web/package.json", "web/package-lock.json"]);
  const r = implicitInstall([cmd("cd web"), run("npm run dev")], files);
  assert.equal(r.steps.length, 3);
  assert.equal(r.steps[0].command, "cd web");
  assert.equal(r.steps[1].command, "npm ci");
  assert.equal(r.steps[1].cwd, ".");
  assert.match(r.notes[0], /in web/);
});

test("fix1: cd inside the run step -> install in a subshell before it, carried folder unchanged", () => {
  const files = new Set(["app/client/package.json", "app/client/pnpm-lock.yaml"]);
  const r = implicitInstall([run("cd app/client\nnpm run dev")], files);
  assert.equal(r.steps[0].command, "(cd app/client && pnpm install)");
  assert.equal(r.steps[1].command, "cd app/client\nnpm run dev");
});

test("fix1: root package.json only, run step in a subfolder without one -> no install", () => {
  const files = new Set(["package.json", "package-lock.json", "docs/readme.md"]);
  assert.equal(implicitInstall([cmd("cd docs"), run("npm start")], files).steps.length, 2);
});

test("fix1: an explicit cwd resets the carried folder; unknown cd target -> no guess", () => {
  const files = new Set(["b/package.json", "a/package.json"]);
  assert.equal(implicitInstall([cmd("cd a"), run("npm start", "b")], files).steps[1].cwd, "b");
  assert.equal(implicitInstall([cmd("cd $DIR"), run("npm start")], files).steps.length, 2);
  assert.equal(dirAfter(".", ["cd a/../b", "cd ./c/"]), "b/c");
  assert.equal(dirAfter(".", ["cd .."]), null);
  assert.equal(dirAfter("x", ["cd ~/y"]), null);
});

test("fix1: README install before the run step still means no extra install", () => {
  const files = new Set(["web/package.json"]);
  assert.equal(implicitInstall([cmd("cd web"), cmd("npm install"), run("npm run dev")], files).steps.length, 3);
});

test("fix1: ERESOLVE is case-insensitive and also read from npm's debug log", () => {
  assert.match(retryFor("npm install", "npm error code eresolve").command, /--legacy-peer-deps/);
  assert.equal(retryFor("npm install", "npm ERR! A complete log of this run can be found in: /x.log"), null);
  const r = retryFor("npm install", "npm ERR! A complete log ...", { npmLog: "verbose stack Error: ERESOLVE could not resolve" });
  assert.equal(r.command, "npm install --legacy-peer-deps");
});

test("fix1: corepack crash on a pinned pnpm -> exact version via npx", () => {
  const log = "Internal Error: Error when performing the request to https://registry.npmjs.org/pnpm/-/pnpm-8.6.0.tgz\n    at corepack/dist/lib/corepack.cjs";
  const r = retryFor("pnpm install && pnpm dev", log, { packageManager: "pnpm@8.6.0+sha512.abc" });
  assert.equal(r.command, "npx -y pnpm@8.6.0 install && npx -y pnpm@8.6.0 dev");
  assert.match(r.note, /8\.6\.0/);
  assert.equal(retryFor("pnpm install", log, {}), null, "no pin -> no guess");
  assert.equal(retryFor("pnpm install", "ERR_PNPM_FETCH_404", { packageManager: "pnpm@8.6.0" }), null, "not a corepack crash");
  assert.equal(pinnedPnpm("pnpm@9"), null, "only an exact version");
  assert.equal(pinnedPnpm("yarn@4.1.0"), null);
  assert.equal(pinnedPnpm("pnpm@10.2.1-rc.1"), "10.2.1-rc.1");
});

test("fix1: npm log command and packageManager parser", () => {
  assert.match(npmLogCmd(3.2), /-mmin -4 /);
  assert.match(npmLogCmd("x"), /-mmin -1 /);
  assert.match(npmLogCmd(1e9), /-mmin -120 /);
  assert.equal(packageManagerOf('{"name":"x","packageManager":"pnpm@8.6.0"}'), "pnpm@8.6.0");
  assert.equal(packageManagerOf("not json"), null);
  assert.equal(packageManagerOf('{"packageManager":3}'), null);
});

import { PY_BUILD_FAIL, noPythonLine, parseProbe, pyBlocker, pyProbeCmd, pyRequirementsOf, pythonPin, requiresPythonOf, requiresPythonPick } from "../runner/adapt.mjs";
import { freshVenvCmd } from "../runner/execute.mjs";
import { decideBlame } from "../runner/blame.mjs";

test("fix2: requires-python pins a version only when it rules out 3.12", () => {
  assert.equal(requiresPythonPick(">=3.8,<3.11"), "3.10");
  assert.equal(requiresPythonPick(">=3.9"), null);
  assert.equal(requiresPythonPick("==3.9.*"), "3.9");
  assert.equal(requiresPythonPick("~3.10"), "3.10");
  assert.equal(requiresPythonPick("^3.9"), null);
  assert.equal(requiresPythonPick("<3.8"), null, "nothing we offer fits -> no pin");
  assert.equal(requiresPythonOf('[project]\nname = "x"\nrequires-python = ">=3.8, <3.12"\n'), ">=3.8, <3.12");
  assert.equal(requiresPythonOf('[tool.poetry.dependencies]\npython = "~3.9"\nflask = "^2"\n'), "~3.9");
  assert.deepEqual(pythonPin({ requiresPython: ">=3.8,<3.12" }), { version: "3.11", from: "pyproject requires-python" });
  assert.deepEqual(pythonPin({ pythonVersion: "3.9.7", requiresPython: "<3.11" }), { version: "3.9", from: ".python-version" }, ".python-version first");
});

test("fix2: build failures are detected and the requirements file is found", () => {
  assert.ok(PY_BUILD_FAIL.test("error: subprocess-exited-with-error\n  Getting requirements to build wheel did not run successfully."));
  assert.ok(PY_BUILD_FAIL.test("ERROR: Failed building wheel for somepkg"));
  assert.ok(!PY_BUILD_FAIL.test("ModuleNotFoundError: No module named 'flask'"));
  assert.equal(pyRequirementsOf("pip install -r requirements/base.txt"), "requirements/base.txt");
  assert.equal(pyRequirementsOf("python3 -m pip install -e ."), "pyproject.toml");
  assert.equal(pyRequirementsOf("pip install somepkg"), null);
  assert.equal(pyRequirementsOf("npm install -r x"), null);
});

test("fix2: probe tries 3.12 down to 3.9 with wheels only; output parsed", () => {
  const c = pyProbeCmd("requirements.txt");
  assert.match(c, /for v in 3\.12 3\.11 3\.10 3\.9;/);
  assert.match(c, /--only-binary :all:/);
  assert.doesNotMatch(c, /setuptools/);
  assert.deepEqual(parseProbe("__CS_PY__=err=Because numpy==1.21.2 has no wheels with a matching Python ABI tag\n__CS_PY__=3.9\n"), { version: "3.9", pkg: "numpy==1.21.2" });
  assert.deepEqual(parseProbe("__CS_PY__=err=x\n__CS_PY__=none"), { none: true, pkg: null });
  assert.equal(parseProbe("uv: command not found"), null);
  assert.equal(parseProbe("__CS_PY__=missing"), null);
  assert.equal(pyBlocker("Because only somepkg<=0.3 is available and you require somepkg>0.4"), "somepkg<=0.3");
});

test("fix2: fresh venv never seeds setuptools; no-version result is grey with the package named", () => {
  assert.doesNotMatch(freshVenvCmd("3.9"), /--seed|setuptools/);
  assert.match(freshVenvCmd("3.9"), /uv venv --python 3\.9 /);
  const b = decideBlame({ index: 0, status: "failed", exit_code: 1, command: "pip install -r requirements.txt",
    log_tail: "ERROR: Failed building wheel for oldpkg\n" + noPythonLine("oldpkg==0.1") + "\n" });
  assert.equal(b.blame, "environment");
  assert.match(b.reason, /oldpkg==0\.1/);
});

import { detectStandard, localRefs, resolveRef } from "../runner/infer.mjs";
const tree = (t) => ({ files: new Set(Object.keys(t)), read: async (p) => (p in t ? t[p] : null) });

test("fix3: a sole static page 2 levels deep is served when all its local files exist", async () => {
  const p = await detectStandard(tree({ "README.md": "", "site/pages/home.html": '<link href="../css/a.css"><img src="pic.png"><a href="https://x.test/">x</a><a href="#top">t</a>',
    "site/css/a.css": "", "site/pages/pic.png": "" }));
  assert.equal(p.from, "site/pages/home.html");
  assert.equal(p.steps.length, 1);
  assert.equal(p.steps[0].cwd, "site", "served from the folder that holds the page and its files");
  assert.equal(p.steps[0].ready_url, "http://127.0.0.1:8000/pages/home.html");
  assert.match(p.note, /we served site and opened pages\/home\.html/);
});

test("fix3: the most linked page wins; a tie stays grey with no steps", async () => {
  const win = await detectStandard(tree({ "a.html": '<a href="main.html">m</a>', "b.html": '<a href="main.html">m</a>', "main.html": '<a href="a.html">a</a>' }));
  assert.equal(win.from, "main.html");
  assert.equal(win.steps[0].ready_url, "http://127.0.0.1:8000/main.html");
  const tie = await detectStandard(tree({ "one.html": "<p>1</p>", "two.html": "<p>2</p>" }));
  assert.deepEqual(tie.steps, []);
  assert.match(tie.reason, /tie/);
});

test("fix3: a missing local asset keeps it grey; node_modules/dist/.venv pages and 3-deep pages are ignored", async () => {
  const miss = await detectStandard(tree({ "web/home.html": '<script src="app.js"></script><link href="style.css">', "web/style.css": "" }));
  assert.deepEqual(miss.steps, []);
  assert.match(miss.reason, /1 local file .*app\.js/);
  assert.equal(await detectStandard(tree({ "node_modules/x/index.html": "", "dist/a.html": "", ".venv/b.html": "", "a/b/c/deep.html": "" })), null);
});

test("fix3: a dapp (truffle/hardhat config or web3/ethers code) stays grey, also with index.html", async () => {
  const t = await detectStandard(tree({ "truffle-config.js": "", "app/src/index.html": "<p>x</p>" }));
  assert.deepEqual(t.steps, []);
  assert.match(t.reason, /local chain \+ wallet \(truffle-config\.js\)/);
  const page = await detectStandard(tree({ "ui/home.html": '<script src="main.js"></script>', "ui/main.js": "const p = new Web3('http://localhost:8545');" }));
  assert.deepEqual(page.steps, []);
  assert.match(page.reason, /web3\/ethers code/);
  const root = await detectStandard(tree({ "index.html": "<script>window.ethereum.request({})</script>" }));
  assert.deepEqual(root.steps, []);
  assert.equal((await detectStandard(tree({ "hardhat.config.ts": "", "index.html": "" }))).steps.length, 0);
});

test("fix3: localRefs and resolveRef", () => {
  assert.deepEqual(localRefs(`<a href="mailto:x"></a><img src='i.png'><a href="{{u}}"></a><script src="//cdn.test/x.js"></script><a href="p.html?x=1#y">`), ["i.png", "p.html?x=1#y"]);
  assert.equal(resolveRef("a/b/p.html", "../c.css", "a/b"), "a/c.css");
  assert.equal(resolveRef("p.html", "../out.css", "."), null);
  assert.equal(resolveRef("a/p.html", "/img/x.png", "a"), "a/img/x.png");
  assert.equal(resolveRef("p.html", "my%20pic.png", "."), "my pic.png");
});

import { requestedFile, uniqueFileCd } from "../runner/cdfold.mjs";
const st = (command, cwd = ".") => ({ title: command, command, cwd, kind: "command" });

test("fix6: a root step asking for a file found in exactly one folder runs there, and the folder carries", () => {
  const files = new Set(["README.md", "backend/requirements.txt", "backend/app.py", "frontend/package.json"]);
  const r = uniqueFileCd([st("pip install -r requirements.txt"), st("python app.py")], files);
  assert.deepEqual(r.steps.map((s) => s.cwd), ["backend", "backend"]);
  assert.equal(r.notes[0], "README runs 'pip install -r requirements.txt' at root; requirements.txt is in backend/, we ran it there");
});

test("fix6: two folders with the file, a file at root, or a step with its own cd stay as written", () => {
  const two = new Set(["a/app.py", "b/app.py"]);
  assert.equal(uniqueFileCd([st("python app.py")], two).steps[0].cwd, ".");
  assert.equal(uniqueFileCd([st("python app.py")], new Set(["app.py", "x/app.py"])).steps[0].cwd, ".");
  assert.equal(uniqueFileCd([st("cd x\npython app.py")], new Set(["x/app.py"])).steps[0].cwd, ".");
  assert.equal(uniqueFileCd([st("python app.py")], new Set(["node_modules/p/app.py"])).steps[0].cwd, ".");
  assert.equal(uniqueFileCd([st("python app.py", "srv")], new Set(["x/app.py"])).steps[0].cwd, "srv");
});

test("fix6: the carried folder stops when the root has the next step's file and that folder does not", () => {
  const files = new Set(["api/go.mod", "api/main.go", "package.json"]);
  const r = uniqueFileCd([st("go run ."), st("npm install"), st("npm start")], files);
  assert.deepEqual(r.steps.map((s) => s.cwd), ["api", ".", "."]);
  const nested = uniqueFileCd([st("python src/app.py")], new Set(["svc/src/app.py"]));
  assert.equal(nested.steps[0].cwd, "svc", "matches the requested path, not only the file name");
});

test("fix6: requestedFile reads the file each tool asks for", () => {
  assert.equal(requestedFile("python3 -u main.py --x"), "main.py");
  assert.equal(requestedFile("pip3 install -r reqs/dev.txt"), "reqs/dev.txt");
  assert.equal(requestedFile("python -m pip install -r requirements.txt"), "requirements.txt");
  assert.equal(requestedFile("streamlit run dash.py"), "dash.py");
  assert.equal(requestedFile("uvicorn app.main:app --reload"), "app/main.py");
  assert.equal(requestedFile("npm run dev"), "package.json");
  assert.equal(requestedFile("go run ."), "go.mod");
  assert.equal(requestedFile("python -m http.server"), null);
  assert.equal(requestedFile("echo hi"), null);
});
