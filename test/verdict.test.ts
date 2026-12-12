// P4 verdict model: real gallery cases run through the publish-side blame rules and the Worker's verdictOf.
// Only readme_problem and needs_tool are "did not start cold"; a runner fault is "Not decided".
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHints, decideBlame, readmeEvidence } from "../runner/blame.mjs";
import { commandKind, coverageGreyReason, verdictOf } from "../src/validate.ts";
import { dispatchLeft, takeDispatch } from "../src/db.ts";

const FIXTURE = { owner: "Tharun2075", name: "coldstart-fixture-broken" };
const failedCard = (step: any, ctx: any = {}, repo: any = { owner: "pallets", name: "flask" }) => {
  const first_failure = { ...step, ...decideBlame(step, ctx) };
  return { first_failure, ...verdictOf({ status: "failed", first_failure, repo }) };
};

test("mfg4ceww1wf2 / bhvr: an interactive scaffold prompt is Not decided (unknown), never red", () => {
  const c = failedCard({ index: 0, command: "bun create bhvr@latest my-app", status: "failed", exit_code: 1, log_tail: " ERROR  Project creation cancelled." });
  assert.equal(c.outcome, "inconclusive_runner");
  assert.equal(c.started_cold, "unknown");
  assert.match(String(c.reason), /^our runner could not answer the command's interactive prompts/);
});

test("docker-flask: no Docker daemon for repository code is Not decided", () => {
  const c = failedCard({ index: 0, command: "docker compose up --build", status: "failed", exit_code: 1,
    log_tail: "unable to get image 'helloflask-worker': permission denied while trying to connect to the docker API at unix:///var/run/docker.sock" });
  assert.equal(c.outcome, "inconclusive_runner");
  assert.equal(c.started_cold, "unknown");
  assert.match(String(c.reason), /could not give the step a Docker daemon/);
});

test("gin: running example code the README says to save first is Not decided, quoting the README lines", () => {
  const md = "## Quick start\n1. Save the code above as `main.go`\n2. Run the application:\n   go run main.go";
  const ev = readmeEvidence(md, ["go run main.go"]);
  const c = failedCard({ index: 0, command: "go run main.go", status: "failed", exit_code: 1, log_tail: "stat main.go: no such file or directory" },
    { createHints: createHints(md, ["go run main.go"]), evidence: ev, ran: ["go run main.go"] });
  assert.equal(c.outcome, "inconclusive_runner");
  assert.ok(c.first_failure.evidence.some((l: any) => l.n === 4 && l.text === "go run main.go"));
});

// pallets/flask README at 49943b5a (card 6pqspvx4k8qi): line 23 "# save this as app.py", line 34 "$ flask run", no install line.
const FLASK_MD = Array.from({ length: 40 }, (_, i) => (i === 22 ? "# save this as app.py" : i === 33 ? "$ flask run" : i === 35 ? " * Running on http://127.0.0.1:5000/" : "text"))
  .join("\n");
test("flask 6pqspvx4k8qi: re-checked on the full README -> Not decided (save app.py first), with lines 23 and 34 quoted", () => {
  const ev = readmeEvidence(FLASK_MD, ["flask run"]);
  assert.equal(ev.installs.length, 0);
  const c = failedCard({ index: 0, command: "flask run", status: "failed", exit_code: 127, log_tail: "/bin/bash: line 1: flask: command not found" },
    { evidence: ev, ran: ["flask run"] });
  assert.equal(c.outcome, "inconclusive_runner");
  assert.deepEqual(c.first_failure.evidence.map((l: any) => l.n), [23, 34]);
  assert.match(c.first_failure.evidence_note, /no line in the full README installs flask/);
});

test("README blame needs evidence: an install line anywhere in the README makes it 'extraction missed a README step'", () => {
  const md = "# app\n\nSetup:\n\n    pip install -r requirements.txt\n\n## Run\n```\nflask run\n```";
  const c = failedCard({ index: 0, command: "flask run", status: "failed", exit_code: 127, log_tail: "flask: command not found" },
    { evidence: readmeEvidence(md, ["flask run"]), ran: ["flask run"] });
  assert.equal(c.outcome, "inconclusive_runner");
  assert.equal(c.first_failure.evidence_note, "extraction missed a README step");
  assert.deepEqual(c.first_failure.evidence.map((l: any) => l.n), [5]);
  // ...but a README with no install anywhere keeps the red README verdict, with the failing line quoted.
  const md2 = "# fixture\n## Quickstart\n```bash\nnpm run dev\n```";
  const r = failedCard({ index: 0, command: "npm run dev", status: "failed", exit_code: 127, log_tail: "sh: 1: vite: not found" },
    { evidence: readmeEvidence(md2, ["npm run dev"]), ran: ["npm run dev"] }, FIXTURE);
  assert.equal(r.outcome, "readme_problem");
  assert.equal(r.started_cold, "no");
  assert.deepEqual(r.first_failure.evidence, [{ n: 4, text: "npm run dev" }]);
  // Ship gate: the same README fault on a repository that is not our fixture is grey "not verified", never red.
  const g = failedCard({ index: 0, command: "npm run dev", status: "failed", exit_code: 127, log_tail: "sh: 1: vite: not found" },
    { evidence: readmeEvidence(md2, ["npm run dev"]), ran: ["npm run dev"] }, { owner: "vuejs", name: "vue-hackernews-2.0" });
  assert.equal(g.outcome, "not_verified");
  assert.equal(g.started_cold, "unknown");
  assert.match(String(g.reason), /^README problem suspected, not verified/);
});

test("server answers: HTTP 4xx is not a start, and a legacy run without a recorded status is relabelled", () => {
  const run = (http_status?: number) => verdictOf({ status: "passed", steps: [{ status: "passed", kind: "server", command: "npm start",
    ready_url: "http://127.0.0.1:8080/", ...(http_status ? { http_status } : {}) }] });
  assert.equal(run(200).outcome, "started");
  assert.equal(run(404).outcome, "not_verified");
  assert.match(String(run(404).reason), /HTTP 404 .* startup not verified/);
  assert.equal(run().outcome, "not_verified");
  assert.match(String(run().reason), /^legacy result, startup not verified/);
});

test("a tool named in the README prerequisites is needs_tool (red) on a fixture or with the line quoted; grey otherwise", () => {
  const step = { index: 0, command: "just dev", status: "failed", exit_code: 127, log_tail: "/bin/bash: line 1: just: command not found" };
  const c = failedCard(step, { prereqs: "Requirements: Go 1.22 and just" }, FIXTURE);
  assert.equal(c.first_failure.blame, "prerequisite");
  assert.equal(c.outcome, "needs_tool");
  assert.equal(c.started_cold, "no");
  // Third-party repo, no quoted README prerequisite line: same gate as README blame.
  const g = failedCard(step, { prereqs: "Requirements: Go 1.22 and just" });
  assert.equal(g.outcome, "not_verified");
  assert.match(String(g.reason), /^missing tool suspected, not verified/);
  const ff = { ...g.first_failure, evidence: [{ n: 12, text: "Requirements: Go 1.22 and just" }] };
  assert.equal(verdictOf({ status: "failed", coverage: { verdict: "complete" }, first_failure: ff, repo: { owner: "pallets", name: "flask" } }).outcome, "needs_tool");
  // P18: without a complete planner pass the same quoted line stays grey.
  assert.equal(verdictOf({ status: "failed", first_failure: ff, repo: { owner: "pallets", name: "flask" } }).outcome, "not_verified");
});

test("what 'started' means: server = HTTP code from the probe; CLI = smoke check; install/tests only never 'started'", () => {
  const srv = verdictOf({ status: "passed", steps: [{ status: "passed", command: "npm i" }, { status: "passed", kind: "server", command: "npm run dev",
    ready_url: "http://127.0.0.1:5173/", ready_url_hit: "http://localhost:5173/", http_status: 200 }] });
  assert.equal(srv.outcome, "started");
  assert.equal(srv.proof?.text, "server answered HTTP 200 at http://localhost:5173/");
  const cli = verdictOf({ status: "passed", steps: [{ status: "passed", command: "pip install httpie" }, { status: "passed", command: "http --version" }] });
  assert.equal(cli.outcome, "smoke_passed");
  assert.equal(cli.started_cold, "not_applicable");
  assert.equal(cli.proof?.text, "install + http --version exited 0");
  assert.equal(cli.proof?.label, "CLI/library smoke check passed, not an app start");
  // Live cards 4bn9fc4p2xse and ax453mt82v2c: exit 0 with no HTTP probe is never "started".
  for (const cmd of ["pnpm run setup", "set -o pipefail && go test fmt -json | tparse -all"])
    assert.equal(verdictOf({ status: "passed", steps: [{ status: "passed", kind: "command", command: cmd }] }).outcome, "smoke_passed", cmd);
  const inst = verdictOf({ status: "passed", steps: [{ status: "passed", command: "go install github.com/mfridman/tparse@latest" }] });
  assert.equal(inst.outcome, "steps_passed");
  assert.equal(inst.started_cold, "not_applicable");
  const tests = verdictOf({ status: "passed", steps: [{ status: "passed", command: "make install-dev-dependencies" }, { status: "passed", command: "make test" }] });
  assert.equal(tests.outcome, "steps_passed");
  assert.match(String(tests.proof?.text), /^installed \/ tests passed/);
  assert.equal(commandKind("npm install --global serve"), "install");
  assert.equal(commandKind("cd app && npm ci"), "install");
  assert.equal(commandKind("npx serve"), "run");
  assert.equal(verdictOf({ status: "incomplete", error: "Execute job produced no result" }).started_cold, "unknown");
  assert.equal(verdictOf({ status: "no_quickstart" }).outcome, "no_quickstart");
  assert.equal(verdictOf({ status: "running" }).outcome, null);
});

test("global dispatch budget: at most N dispatches per clock hour across all callers; next hour resets", () => {
  const d = new DatabaseSync(":memory:");
  d.exec(`CREATE TABLE dispatch(hour INTEGER PRIMARY KEY, n INTEGER NOT NULL)`);
  const sql = { exec(q: string, ...a: any[]) {
    const st = d.prepare(q);
    if (/^\s*SELECT/i.test(q)) { const rows = st.all(...a); return { toArray: () => rows, rowsWritten: 0 }; }
    const r = st.run(...a); return { toArray: () => [], rowsWritten: Number(r.changes) };
  } };
  const H = 495_000;
  assert.equal(dispatchLeft(sql, H, 60), 60);
  takeDispatch(sql, H, 4); takeDispatch(sql, H, 56);
  assert.equal(dispatchLeft(sql, H, 60), 0);
  takeDispatch(sql, H, 0);
  assert.equal(dispatchLeft(sql, H, 60), 0);
  assert.equal(dispatchLeft(sql, H + 1, 60), 60);
  takeDispatch(sql, H + 30, 1); // old hours are pruned
  assert.equal((d.prepare(`SELECT COUNT(*) AS c FROM dispatch WHERE hour=?`).get(H) as any).c, 0);
});

// P8: a grey row because the README needs a database, .env secrets or API keys says so plainly (batch bxc6ihqvmrdti rows).
test("grey reason: database / secrets / outside service the README lists are said plainly", () => {
  const db = verdictOf({ status: "failed", repo: { owner: "Gaurav23V", name: "HackOdisha_3.O" },
    first_failure: { step: 1, exit: 1, reason: "x" }, steps: [{ command: "node server.js", exit: 1 }],
    coverage: { verdict: "incomplete", reasons: ["cannot execute (database): cd Server\nnode server.js", "not complete: needs MONGO_URI in .env"] } });
  assert.equal(db.outcome, "not_verified");
  assert.match(db.reason!, /^not verified: needs a database \/ secret keys the README lists; a judge would need them too \(/);
  assert.match(coverageGreyReason("not complete: set OPENAI_API_KEY"), /needs a database \/ secret keys the README lists/);
  assert.match(coverageGreyReason("cannot execute (database): go run cmd/server/main.go; The application requires a PostgreSQL"), /secret keys the README lists/);
  assert.match(coverageGreyReason("omitted prerequisite: MetaMask browser extension; cannot execute (external_service): npm run dev"),
    /^not verified: needs an outside account or service the README lists; a judge would need it too/);
  // nothing about databases or secrets: the old honest wording stays
  assert.match(coverageGreyReason("omitted step: npm run build"), /^not verified: Prune's coverage check found the plan incomplete \(omitted step/);
  assert.match(coverageGreyReason(""), /^not verified: Prune's coverage check found the plan incomplete \[category: extraction defect\]$/);
});
