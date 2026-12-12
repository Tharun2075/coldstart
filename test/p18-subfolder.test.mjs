// P18 fix 2: a step whose manifest lives in a subfolder (PekaVengers-style frontend/ + backend/). Real bash, temp folders.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { inManifestDir, manifestOf } from "../runner/execute.mjs";

function repo(dirs) {
  const root = mkdtempSync(join(tmpdir(), "cs-p18-"));
  for (const d of dirs) { mkdirSync(join(root, d), { recursive: true }); writeFileSync(join(root, d, "package.json"), "{}"); }
  mkdirSync(join(root, "bin"));
  // a fake npm that prints where it ran
  writeFileSync(join(root, "bin", "npm"), "#!/bin/sh\necho \"RAN:$(basename \"$PWD\"):$*\"\n", { mode: 0o755 });
  return root;
}
const sh = (root, cmd) => spawnSync("/bin/bash", ["-c", inManifestDir(cmd)], { cwd: root, encoding: "utf8", env: { PATH: `${join(root, "bin")}:/usr/bin:/bin` } });

test("manifestOf names the file a command needs", () => {
  assert.equal(manifestOf("npm install"), "package.json");
  assert.equal(manifestOf("pip install -r requirements.txt"), "requirements.txt");
  assert.equal(manifestOf("go run ."), "go.mod");
  assert.equal(manifestOf("npm i -g serve"), null);
  assert.equal(manifestOf("python app.py"), null);
});

test("manifest only in one subfolder: the step runs there", () => {
  const root = repo(["client"]);
  try {
    const r = sh(root, "npm run dev");
    assert.match(r.stdout, /RAN:client:run dev/);
    assert.match(r.stdout, /ran in client\/, the one subfolder/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("install with frontend/ and backend/: each installs in its own folder; a non-install step is left alone", () => {
  const root = repo(["frontend", "backend"]);
  try {
    const r = sh(root, "npm install");
    assert.match(r.stdout, /RAN:backend:install/);
    assert.match(r.stdout, /RAN:frontend:install/);
    assert.equal(r.status, 0);
    const d = sh(root, "npm start");
    assert.match(d.stdout, /RAN:cs-p18-[^:]+:start/); // unchanged: ran at the root
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("manifest present here, or a command with its own cd: unchanged", () => {
  const root = repo([".", "client"]);
  try { assert.match(sh(root, "npm install").stdout, /RAN:cs-p18-[^:]+:install/); }
  finally { rmSync(root, { recursive: true, force: true }); }
  assert.equal(inManifestDir("cd client && npm install"), "cd client && npm install");
});

test("a failing install in one folder fails the step", () => {
  const root = repo(["frontend", "backend"]);
  writeFileSync(join(root, "bin", "npm"), "#!/bin/sh\n[ \"$(basename \"$PWD\")\" = backend ] && exit 3; echo ok\n", { mode: 0o755 });
  try { assert.notEqual(sh(root, "npm install").status, 0); }
  finally { rmSync(root, { recursive: true, force: true }); }
});
