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
