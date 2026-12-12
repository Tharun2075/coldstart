// P19 item 1: a step whose working folder lacks the file it asks for runs in the ONE component that has it
// (PekaVengers: the plan ran everything in client/, requirements.txt and manage.py are in server/).
import { test } from "node:test";
import assert from "node:assert/strict";
import { uniqueFileCd } from "../runner/cdfold.mjs";

const peka = new Set(["README.md", "client/package.json", "client/src/App.js", "server/requirements.txt", "server/manage.py", "server/api/views.py"]);
const step = (command, cwd = "client", kind = "command") => ({ title: command, command, cwd, kind });

test("Peka: pip install and manage.py move from client/ to server/, npm install stays", () => {
  const r = uniqueFileCd([step("npm install"), step("pip install -r requirements.txt"), step("python manage.py migrate"),
    step("python manage.py runserver", "client", "server")], peka);
  assert.deepEqual(r.steps.map((s) => s.cwd), ["client", "server", "server", "server"]);
  assert.ok(r.notes.some((n) => /server\//.test(n)), r.notes.join("|"));
});

test("a later step whose file is in its own folder stays there", () => {
  const r = uniqueFileCd([step("pip install -r requirements.txt"), step("npm start", "client", "server")], peka);
  assert.deepEqual(r.steps.map((s) => s.cwd), ["server", "client"]);
});

test("two components with the file: ambiguous, the step runs as written", () => {
  const files = new Set([...peka, "worker/requirements.txt"]);
  const r = uniqueFileCd([step("pip install -r requirements.txt")], files);
  assert.equal(r.steps[0].cwd, "client");
});

test("file present in the step's folder: untouched", () => {
  const files = new Set([...peka, "client/requirements.txt"]);
  const r = uniqueFileCd([step("pip install -r requirements.txt")], files);
  assert.equal(r.steps[0].cwd, "client");
});

test("src/main.py asked at root resolves to the one folder holding it", () => {
  const files = new Set(["README.md", "backend/src/main.py", "backend/requirements.txt"]);
  const r = uniqueFileCd([step("pip install -r requirements.txt", "."), step("python src/main.py", ".", "server")], files);
  assert.deepEqual(r.steps.map((s) => s.cwd), ["backend", "backend"]);
});

test("a root file wins for a sub-folder step only when it is the one home", () => {
  const files = new Set(["requirements.txt", "app.py", "web/package.json"]);
  const r = uniqueFileCd([step("pip install -r requirements.txt", "web")], files);
  assert.equal(r.steps[0].cwd, ".");
});

test("P19: 'cd fontend or backend or admin' runs in the first alternative that exists, with a note", async () => {
  const { foldCd } = await import("../runner/cdfold.mjs");
  const dirs = new Set(["frontend", "backend", "admin"]);
  const r = foldCd([{ title: "a", command: "cd fontend or backend or admin", cwd: ".", kind: "command" },
    { title: "b", command: "npm install", cwd: ".", kind: "command" }], "", "Foody", dirs);
  assert.deepEqual(r.steps.map((s) => [s.command, s.cwd]), [["npm install", "backend"]]);
  assert.match(r.notes.join(" "), /alternatives/);
});
