// P12: the README gives no run steps, so the plan comes from the project's standard files. Synthetic fixtures only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { candidateDirs, detectStandard, nodePort, pyEntry, inferredNote } from "../runner/infer.mjs";

const repo = (tree) => ({ files: new Set(Object.keys(tree)), read: async (p) => (p in tree ? tree[p] : null) });
const cmds = (p) => p.steps.map((s) => `${s.cwd}|${s.kind}|${s.command}`);

test("node app: lockfile picks the manager, start beats dev, server step on the script's port", async () => {
  const p = await detectStandard(repo({ "package.json": JSON.stringify({ scripts: { dev: "vite", start: "node server.js --port 4000" } }), "pnpm-lock.yaml": "", "server.js": "" }));
  assert.equal(p.from, "package.json");
  assert.deepEqual(cmds(p), [".|command|pnpm install", ".|server|pnpm run start"]);
  assert.equal(p.steps[1].ready_url, "http://127.0.0.1:4000/");
  assert.ok(p.steps.every((s) => s.inferred === true));
});

test("node app without a lockfile uses npm; dev script with vite gets port 5173", async () => {
  const p = await detectStandard(repo({ "package.json": JSON.stringify({ scripts: { dev: "vite", build: "vite build" } }) }));
  assert.deepEqual(cmds(p), [".|command|npm install", ".|server|npm run dev"]);
  assert.equal(p.steps[1].ready_url, "http://127.0.0.1:5173/");
});

test("package.json with only build/test scripts does not count as a start", async () => {
  assert.equal(await detectStandard(repo({ "package.json": JSON.stringify({ scripts: { build: "tsc", test: "jest" } }) })), null);
  assert.equal(await detectStandard(repo({ "package.json": "{not json" })), null);
});

test("static site: index.html with no package.json is served by the Python static server", async () => {
  const p = await detectStandard(repo({ "index.html": "<html></html>", "style.css": "" }));
  assert.equal(p.from, "index.html");
  assert.deepEqual(cmds(p), [".|server|python3 -m http.server 8000 --bind 127.0.0.1"]);
});

test("flask entry from imports: app.run keeps its own port", async () => {
  const p = await detectStandard(repo({ "requirements.txt": "flask\n", "app.py": "from flask import Flask\napp = Flask(__name__)\nif __name__ == '__main__':\n    app.run(debug=True, port=5050)\n" }));
  assert.equal(p.from, "requirements.txt");
  assert.deepEqual(cmds(p), [".|command|python3 -m venv .venv\nsource .venv/bin/activate\npip install -r requirements.txt", ".|server|python app.py"]);
  assert.equal(p.steps[1].ready_url, "http://127.0.0.1:5050/");
});

test("streamlit entry found from imports in a non-standard file name", async () => {
  const p = await detectStandard(repo({ "requirements.txt": "streamlit\n", "dashboard.py": "import streamlit as st\nst.title('x')\n", "utils.py": "import os\n" }));
  assert.equal(p.steps[1].command, "streamlit run dashboard.py --server.headless true --server.port 8501 --server.address 127.0.0.1");
  assert.equal(p.steps[1].ready_url, "http://127.0.0.1:8501/");
});

test("fastapi and django entries", () => {
  assert.equal(pyEntry("main.py", "from fastapi import FastAPI\napi = FastAPI()\n").command, "uvicorn main:api --host 127.0.0.1 --port 8000");
  assert.equal(pyEntry("manage.py", "import os\nfrom django.core.management import execute_from_command_line\n").command, "python manage.py runserver 127.0.0.1:8000");
  assert.equal(pyEntry("util.py", "import os\nprint(1)\n"), null);
});

test("python manifest without a web entry gives no plan", async () => {
  assert.equal(await detectStandard(repo({ "requirements.txt": "numpy\n", "train.py": "import numpy\n" })), null);
});

test("monorepo: nothing at the root, the client/ folder's package.json runs in client/", async () => {
  const p = await detectStandard(repo({ "LICENSE": "", "client/package.json": JSON.stringify({ scripts: { start: "react-scripts start" } }), "client/yarn.lock": "",
    "server/package.json": JSON.stringify({ scripts: { start: "node index.js" } }) }));
  assert.equal(p.from, "client/package.json");
  assert.deepEqual(cmds(p), ["client|command|yarn install", "client|server|yarn run start"]);
});

test("go module with package main: go run . on the port in main.go", async () => {
  const p = await detectStandard(repo({ "go.mod": "module example.com/x\n", "main.go": "package main\nfunc main(){ http.ListenAndServe(\":9090\", nil) }\n" }));
  assert.equal(p.from, "go.mod");
  assert.deepEqual(cmds(p), [".|server|go run ."]);
  assert.equal(p.steps[0].ready_url, "http://127.0.0.1:9090/");
});

test("Dockerfile alone gives no steps and a grey reason", async () => {
  const p = await detectStandard(repo({ "Dockerfile": "FROM scratch\n", "notes.txt": "" }));
  assert.equal(p.from, "Dockerfile");
  assert.deepEqual(p.steps, []);
  assert.match(p.reason, /no container daemon/);
});

test("candidate folders: root first, preferred names next, hidden and build folders skipped", () => {
  assert.deepEqual(candidateDirs(new Set(["a.txt", "zeta/x", "server/y", "client/z", ".github/w", "node_modules/q", "deep/er/f"])), [".", "client", "server", "zeta"]);
  assert.equal(nodePort("ng serve"), 4200);
  assert.equal(inferredNote("client/package.json"), "README gives no run steps; we tried the standard way from client/package.json");
});
