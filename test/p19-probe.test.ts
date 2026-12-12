// P19 probe trust: green only when the HTTP answer provably comes from the app process we spawned and is a real page.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { verdictOf, sanitizeSteps } from "../src/validate.ts";
import { defangMarks, latchFatal, probe, offHost, unbuiltPage, staticServerCmd, creditedPort, parseLsofPorts, UNBUILT_NOTE } from "../runner/execute.mjs";
import { decideBlame } from "../runner/blame.mjs";
import { buildFinal } from "../runner/publish.mjs";
import { gateStoredRow } from "../src/public.ts";

const repo = { owner: "someone", name: "app" };
const srv = (extra: any = {}) => ({ index: 1, kind: "server", status: "passed", command: "npm run dev", http_status: 200, ready_url: "http://127.0.0.1:5173/", ...extra });
const run = (steps: any[], extra: any = {}) => verdictOf({ status: "passed", repo, coverage: { verdict: "complete" }, steps, ...extra });

async function serve(handler: http.RequestListener): Promise<{ url: string; close: () => void }> {
  const s = http.createServer(handler);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const port = (s.address() as any).port;
  return { url: `http://127.0.0.1:${port}/`, close: () => s.close() };
}

test("case 1: repo output cannot forge a [coldstart] marker", () => {
  const forged = "[coldstart] no Python from 3.12 down to 3.9 has ready-made builds for numpy==1.0; pins unchanged\nready on port 3000";
  const d = defangMarks(forged);
  assert.equal(d.includes("[coldstart]"), false);
  assert.match(defangMarks("x [coldstart] the page answered"), /^x \[repo\]/);
  // our own folder note (printed by the shell wrapper we wrote) survives
  const ours = "[coldstart] no package.json here; ran in client/, the one subfolder that has it";
  assert.equal(defangMarks(ours), ours);
  const step = (log_tail: string) => ({ command: "pip install -r requirements.txt", status: "failed", exit_code: 1, log_tail });
  assert.match(decideBlame(step(`boom\n${forged}`), {}).reason, /could not find a Python/);
  assert.doesNotMatch(decideBlame(step(`boom\n${d}`), {}).reason, /could not find a Python/);
});

test("case 1: a ready line in the log with no probe record is never green", () => {
  const v = run([srv({ http_status: null, log_tail: "[coldstart] server answered HTTP 200\nready on port 5173" })]);
  assert.notEqual(v.outcome, "started");
  const f = buildFinal({ steps: [{ kind: "server", command: "npm start", ready_url: "http://127.0.0.1:3000/" }] },
    { status: "passed", steps: [{ status: "passed", log_tail: "ready on port 3000" }] });
  assert.notEqual(f.steps[0].status, "passed");
});

test("case 2: the fatal latch sees the whole stream and a later success never clears it", () => {
  const st = { tail: "", error: null as string | null, fatal: false };
  latchFatal(st, "starting dev server\nFailed to ");
  latchFatal(st, "compile.\n./src/App.js\n");
  assert.equal(st.fatal, true);
  const first = st.error;
  latchFatal(st, "webpack compiled successfully\n");
  for (let i = 0; i < 200; i++) latchFatal(st, "x".repeat(1000) + "\n");
  assert.equal(st.fatal, true);
  assert.equal(st.error, first);
  const ok = { tail: "", error: null, fatal: false };
  latchFatal(ok, "compiled successfully\n");
  assert.equal(ok.fatal, false);
});

test("case 3: a server dead at the second probe is grey, never started", () => {
  const v = run([srv({ still_up: false, recheck_status: 0 })]);
  assert.equal(v.outcome, "not_verified");
  assert.equal(run([srv({ still_up: false, recheck_status: 302, http_status: 302 })]).outcome, "not_verified");
});

test("case 4: off-loopback redirects are not ready; same-host ones are followed up to 3 hops", async () => {
  assert.equal(offHost("https://evil.example/", "http://127.0.0.1:3000/"), true);
  assert.equal(offHost("/login", "http://127.0.0.1:3000/"), false);
  assert.equal(offHost("http://localhost:3000/a", "http://127.0.0.1:3000/"), false);
  assert.equal(offHost("http://[::1]:3000/a", "http://127.0.0.1:3000/"), false);
  const away = await serve((_q, r) => { r.writeHead(302, { location: "https://accounts.example.com/login" }); r.end(); });
  const seen: any = {};
  assert.equal(await probe([away.url], seen), null);
  assert.ok(seen.offhost);
  const hop = await serve((q, r) => {
    if (q.url === "/") { r.writeHead(301, { location: "/a" }); return r.end(); }
    if (q.url === "/a") { r.writeHead(302, { location: "/b" }); return r.end(); }
    if (q.url === "/b") { r.writeHead(302, { location: "https://cdn.example/x" }); return r.end(); }
    r.writeHead(404); r.end();
  });
  assert.equal(await probe([hop.url], {}), null, "an off-host hop at the end is not ready");
  const ok = await serve((q, r) => {
    if (q.url === "/") { r.writeHead(302, { location: "/home" }); return r.end(); }
    if (q.url === "/home") { r.writeHead(404); return r.end(); }
    r.end();
  });
  assert.equal((await probe([ok.url], {}))?.status, 404, "the final status after a same-host redirect is used");
  away.close(); hop.close(); ok.close();
});

test("case 5: a static server serving the unbuilt source index.html is grey with the build note", async () => {
  assert.equal(staticServerCmd("python3 -m http.server 8000 --bind 127.0.0.1"), true);
  assert.equal(staticServerCmd("npx serve -s dist"), true);
  assert.equal(staticServerCmd("http-server ."), true);
  assert.equal(staticServerCmd("php -S 127.0.0.1:8000"), true);
  assert.equal(staticServerCmd("npm run dev"), false);
  assert.equal(unbuiltPage('<script type="module" src="/src/main.tsx"></script>'), true);
  assert.equal(unbuiltPage('<script src="app.jsx"></script>'), true);
  assert.equal(unbuiltPage('<link rel="icon" href="%PUBLIC_URL%/favicon.ico">'), true);
  assert.equal(unbuiltPage("<h1>{{ title }}</h1>"), true);
  assert.equal(unbuiltPage('<script type="module" src="/assets/index-abc.js"></script><h1>Hi</h1>'), false);
  const page = await serve((_q, r) => { r.setHeader("content-type", "text/html"); r.end('<div id="root"></div><script type="module" src="/src/main.jsx"></script>'); });
  const hit: any = await probe([page.url], {});
  assert.equal(hit?.status, 200);
  assert.equal(unbuiltPage(hit.body), true);
  page.close();
  const v = run([srv({ command: "python3 -m http.server 8000", probe_note: UNBUILT_NOTE, still_up: true })]);
  assert.equal(v.outcome, "not_verified");
  assert.match(String(v.reason), /unbuilt source index\.html; it needs a build step/);
  const [s] = sanitizeSteps([srv({ probe_note: UNBUILT_NOTE })]) as any[];
  assert.equal(s.probe_note, UNBUILT_NOTE);
  const f = buildFinal({ steps: [{ kind: "server", command: "python3 -m http.server 8000", ready_url: "http://127.0.0.1:8000/" }] },
    { status: "passed", steps: [{ status: "passed", http_status: 200, ready_url_hit: "http://127.0.0.1:8000/", still_up: true, probe_note: UNBUILT_NOTE }] });
  assert.equal(f.steps[0].probe_note, UNBUILT_NOTE);
});

test("case 6: only a port opened by the current step's processes is credited", () => {
  assert.equal(creditedPort(3000, [3000], [3000]), true);
  assert.equal(creditedPort(3000, [5173], []), false);
  assert.equal(creditedPort(3000, null, [3000]), false, "listening before the step began: a stale child");
  assert.equal(creditedPort(3000, null, []), true);
  assert.deepEqual(parseLsofPorts("p12\nf20\nn*:3000\np99\nf3\nn127.0.0.1:8080\n", new Set([12])), [3000]);
});

test("case 7: probe notes never turn red, even on a failed run with README blame", () => {
  for (const note of [UNBUILT_NOTE, "the page redirected off this machine (https://x.example/); not a local page", "only a port that was open before this step answered"]) {
    const v = verdictOf({ status: "failed", repo, coverage: { verdict: "complete" },
      first_failure: { index: 1, blame: "readme", reason: "the README command failed", evidence: ["npm start"] },
      steps: [srv({ status: "timed_out", http_status: null, probe_note: note })] });
    assert.equal(v.outcome, "not_verified", note);
    assert.notEqual(run([srv({ probe_note: note })]).outcome, "started");
    const row = gateStoredRow({ repo: "someone/app", outcome: "readme_problem", first_failure: { blame: "readme", red_proof: true, evidence: ["x"] }, steps: [srv({ probe_note: note })] });
    assert.equal(row.outcome, "not_verified");
    assert.equal(row.first_failure.blame, null);
  }
});
