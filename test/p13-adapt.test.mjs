// P13: runner adaptations, on synthetic READMEs and trees only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { adaptCommand, batToShell, implicitInstall, inlineProseCommands, missingServerStep, publicOnlySecrets, pythonPin, retryFor } from "../runner/adapt.mjs";

test("sudo apt install of a tool we have is skipped, sudo dropped from npm/pip", () => {
  const a = adaptCommand("sudo apt install npm\nsudo npm install -g truffle\nsudo pip install flask");
  assert.equal(a.command, "npm install -g truffle\npip install flask");
  assert.ok(a.notes.length >= 2);
  const b = adaptCommand("sudo apt install libpq-dev");
  assert.equal(b.command, "sudo apt install libpq-dev");
  assert.deepEqual(b.notes, []);
});

test("nvm lines use the runner's Node; an all-skipped step becomes true", () => {
  const a = adaptCommand("nvm install latest");
  assert.equal(a.command, "true");
  assert.match(a.notes[0], /runner's Node/);
  assert.deepEqual(adaptCommand("npm run dev"), { command: "npm run dev", notes: [] });
});

test("retry rules: ERESOLVE, pnpm ignored builds, distutils; nothing else", () => {
  assert.equal(retryFor("npm install", "npm ERR! code ERESOLVE").command, "npm install --legacy-peer-deps");
  assert.match(retryFor("pnpm install", "ERR_PNPM_IGNORED_BUILDS x").command, /pnpm@9 install/);
  const d = retryFor("pip install -r requirements.txt", "ModuleNotFoundError: No module named 'distutils'");
  assert.equal(d.venvPython, "3.11");
  assert.equal(retryFor("npm install", "npm ERR! 404 Not Found"), null);
});

test("python pin only for 3.8-3.11, never for open-ended README lines", () => {
  assert.equal(pythonPin({ pythonVersion: "3.10.4\n" })?.version, "3.10");
  assert.equal(pythonPin({ runtime: "python-3.9.18" })?.version, "3.9");
  assert.equal(pythonPin({ pythonVersion: "3.12" }), null);
  assert.equal(pythonPin({ readme: "Requires Python 3.8+" }), null);
  assert.equal(pythonPin({}), null);
});

test("implicit install uses the lockfile's tool before a bare run step", () => {
  const steps = [{ title: "dev", command: "npm run dev", cwd: ".", kind: "server" }];
  const r = implicitInstall(steps, new Set(["package.json", "pnpm-lock.yaml"]));
  assert.equal(r.steps[0].command, "pnpm install");
  assert.match(r.notes[0], /installed dependencies first/);
  assert.equal(implicitInstall(steps, new Set(["package.json", "package-lock.json"])).steps[0].command, "npm ci");
  assert.equal(implicitInstall(steps, new Set(["app.py"])).steps.length, 1);
  const had = [{ command: "npm install", cwd: "." }, ...steps];
  assert.equal(implicitInstall(had, new Set(["package.json"])).steps.length, 2);
});

test("public-only placeholder keys still start the dev server; private keys do not", () => {
  const md = "NEXT_PUBLIC_API_KEY=xxx\n\n```\nnpm install\nnpm run dev\n```";
  const steps = [{ command: "npm install", cwd: "." }];
  const isServer = (c) => /npm run dev/.test(c);
  const m = missingServerStep(steps, md, isServer, ["NEXT_PUBLIC_API_KEY"], () => 3000);
  assert.equal(m.step.kind, "server");
  assert.equal(m.step.ready_url, "http://127.0.0.1:3000/");
  assert.match(m.note, /secrets missing/);
  assert.equal(missingServerStep(steps, md, isServer, ["OPENAI_API_KEY"], () => 3000), null);
  assert.equal(publicOnlySecrets([]), false);
  assert.equal(publicOnlySecrets(["VITE_X", "REACT_APP_Y"]), true);
});

test("inline prose commands and a simple .bat file", () => {
  const md = "## Setup\n- run `install-req.bat` from the folder.\n- then run `python app.py`\n- open `localhost:8000`\n```\nnot this\n```";
  const c = inlineProseCommands(md);
  assert.ok(c.includes("install-req.bat") && c.includes("python app.py"));
  assert.ok(!c.includes("localhost:8000"));
  assert.deepEqual(batToShell("@echo off\npip install -r requirements.txt\npython manage.py runserver\npause"), ["pip install -r requirements.txt", "python3 manage.py runserver"]);
  assert.equal(batToShell("start chrome.exe\npython a.py"), null);
});
