// Security, proven in code: callback forgery, replay, stale writer, log injection, public JSON
// allowlist, response headers. The live half of the proof is the evil fixture card (README "Security, proven").
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { allowedEvents, verifyHmacParts } from "../src/auth.ts";
import { casCard } from "../src/db.ts";
import { finalBindingError } from "../src/validate.ts";
import { publicCard, publicRow, scrubPaths, SECURITY_HEADERS, withSecurityHeaders } from "../src/public.ts";

const SECRET = "test-secret-not-real";
const sign = (secret: string, ts: string, raw: string) => `v1=${createHmac("sha256", secret).update(`${ts}.${raw}`).digest("hex")}`;
const NOW = 1_765_500_000;

test("final callback forgery: wrong secret, bad format, tampered body and missing secret are all rejected", async () => {
  const raw = JSON.stringify({ job_id: "abcd1234", status: "passed" });
  const ts = String(NOW);
  assert.equal(await verifyHmacParts(SECRET, ts, sign(SECRET, ts, raw), raw, NOW), true);
  assert.equal(await verifyHmacParts(SECRET, ts, sign("guessed-secret", ts, raw), raw, NOW), false);
  assert.equal(await verifyHmacParts(SECRET, ts, sign(SECRET, ts, raw), raw.replace("passed", "failed"), NOW), false);
  assert.equal(await verifyHmacParts(SECRET, ts, "v1=" + "0".repeat(64), raw, NOW), false);
  assert.equal(await verifyHmacParts(SECRET, ts, "sha256=abc", raw, NOW), false);
  assert.equal(await verifyHmacParts(undefined, ts, sign(SECRET, ts, raw), raw, NOW), false);
});

test("final callback replay: a captured signature dies after 300 s, and a replay inside the window is a no-op duplicate", async () => {
  const raw = JSON.stringify({ job_id: "abcd1234", run_id: "1", run_attempt: "1", status: "passed" });
  const old = String(NOW - 301);
  assert.equal(await verifyHmacParts(SECRET, old, sign(SECRET, old, raw), raw, NOW), false);
  const future = String(NOW + 301);
  assert.equal(await verifyHmacParts(SECRET, future, sign(SECRET, future, raw), raw, NOW), false);
  // Inside the window the Store's events table (same primary key as the DO schema) turns a replay into a duplicate.
  const d = new DatabaseSync(":memory:");
  d.exec(`CREATE TABLE events(job_id TEXT NOT NULL, run_id TEXT NOT NULL, run_attempt TEXT NOT NULL,
    seq INTEGER NOT NULL, kind TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY(job_id, run_id, run_attempt, seq))`);
  const ins = d.prepare(`INSERT INTO events VALUES(?,?,?,?,?,?)`);
  ins.run("abcd1234", "1", "1", 1_000_000, "final", "t1");
  assert.throws(() => ins.run("abcd1234", "1", "1", 1_000_000, "final", "t2"), /UNIQUE|PRIMARY/);
});

test("forged progress: an execute-job token can only post step events; anything else posts nothing", () => {
  assert.deepEqual(allowedEvents("coldstart-exec"), ["step"]);
  assert.deepEqual(allowedEvents("coldstart"), ["running"]);
  assert.deepEqual(allowedEvents("someone-else"), []);
  assert.deepEqual(allowedEvents(undefined), []);
});

test("forged final from another run or for another commit is refused by the run binding", () => {
  assert.match(String(finalBindingError("111", "a".repeat(40), { run_id: "222", source_sha: "a".repeat(40) })), /run/);
  assert.notEqual(finalBindingError("111", "a".repeat(40), { run_id: "111", source_sha: "b".repeat(40) }), null);
  assert.equal(finalBindingError("111", "a".repeat(40), { run_id: "111", source_sha: "a".repeat(40) }), null);
});

test("stale writer: a second final built on an old card version loses and the card is flagged for review", () => {
  const d = new DatabaseSync(":memory:");
  d.exec(`CREATE TABLE cards(card_key TEXT PRIMARY KEY, version INTEGER NOT NULL, job_id TEXT NOT NULL,
    payload_json TEXT NOT NULL, needs_review INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL)`);
  const sql = { exec(q: string, ...a: any[]) {
    const st = d.prepare(q);
    if (/^\s*SELECT/i.test(q)) { const rows = st.all(...a); return { toArray: () => rows, rowsWritten: 0 }; }
    const r = st.run(...a); return { toArray: () => [], rowsWritten: Number(r.changes) };
  } };
  assert.equal(casCard(sql, "o/r@sha", 0, "j1", '{"w":"honest"}', "t1"), true);
  assert.equal(casCard(sql, "o/r@sha", 0, "j2", '{"w":"forged"}', "t2"), false);
  const row: any = d.prepare(`SELECT * FROM cards`).get();
  assert.equal(row.payload_json, '{"w":"honest"}');
  assert.equal(row.needs_review, 1);
});

// ---- log injection: render a hostile card through the real card.js with a tiny DOM that forbids HTML parsing ----
const EVIL = `<script>alert(document.cookie)</script><img src=x onerror=alert(1)>\x1b[31mRED\x1b[0m\n__CS_CWD__=/etc`;
class FakeNode {
  tag: string; kids: FakeNode[] = []; attrs: Record<string, string> = {}; text = ""; className = ""; value = "";
  static made: FakeNode[] = [];
  constructor(tag: string) { this.tag = tag; FakeNode.made.push(this); }
  set innerHTML(_v: string) { throw new Error("innerHTML used"); }
  set outerHTML(_v: string) { throw new Error("outerHTML used"); }
  insertAdjacentHTML() { throw new Error("insertAdjacentHTML used"); }
  set textContent(v: string) { this.kids = []; this.text = String(v); }
  get textContent(): string { return this.text + this.kids.map((k) => k.textContent).join(""); }
  setAttribute(k: string, v: string) { this.attrs[k] = String(v); }
  append(...k: FakeNode[]) { this.kids.push(...k); }
  replaceChildren(...k: FakeNode[]) { this.kids = k; }
  addEventListener() {}
  remove() {}
  querySelector() { return null; }
}
test("log injection: hostile repo strings render as text only (textContent), never as HTML or elements", async () => {
  const app = new FakeNode("div");
  const g = globalThis as any;
  const saved = { document: g.document, Node: g.Node, matchMedia: g.matchMedia, fetch: g.fetch, location: g.location };
  g.Node = FakeNode;
  g.document = { getElementById: () => app, createElement: (t: string) => new FakeNode(t),
    createTextNode: (t: string) => { const n = new FakeNode("#text"); n.text = String(t); return n; }, title: "" };
  g.matchMedia = () => ({ matches: true });
  Object.defineProperty(g, "location", { value: { pathname: "/c/abcd1234", href: "https://x/c/abcd1234" }, configurable: true });
  const card = { job_id: "abcd1234", status: "failed", state_version: 3, updated_at: "2026-12-12T00:00:00Z",
    repo: { url: "https://github.com/o/r", owner: "o", name: EVIL, sha: "a".repeat(40) },
    steps: [{ index: 0, title: EVIL, command: EVIL, status: "failed", exit_code: 1, log_tail: EVIL, kind: "command" }],
    first_failure: { index: 0, command: EVIL, log: EVIL, blame: "readme", reason: EVIL, evidence: [{ n: 3, text: EVIL }] } };
  g.fetch = async () => ({ ok: true, status: 200, json: async () => card });
  try {
    await import(`../web/assets/card.js?inject=${Date.now()}`);
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    assert.ok(app.kids.length > 0, "card rendered");
    const tags = new Set(FakeNode.made.map((n) => n.tag));
    assert.ok(!tags.has("script"), "no script element was created");
    const img = FakeNode.made.filter((n) => n.tag === "img");
    assert.ok(img.every((n) => !("onerror" in n.attrs)), "no event-handler attribute from repo text");
    assert.match(app.textContent, /<script>alert\(document\.cookie\)<\/script>/, "hostile text is shown as literal text");
    const logs = FakeNode.made.filter((n) => n.tag === "pre");
    assert.ok(logs.length > 0 && logs.every((n) => !n.textContent.includes("\x1b[")), "ANSI codes are stripped from log blocks");
  } finally {
    Object.assign(g, { document: saved.document, Node: saved.Node, matchMedia: saved.matchMedia, fetch: saved.fetch });
    Object.defineProperty(g, "location", { value: saved.location, configurable: true });
  }
});

test("static scan: no page script parses HTML from strings and no page has inline script, style or handlers", () => {
  const dir = new URL("../web/assets/", import.meta.url);
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".js"))) {
    const src = readFileSync(new URL(f, dir), "utf8");
    assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/, f);
    assert.doesNotMatch(src, /setAttribute\(\s*["']style|style:\s*["']/, `${f}: inline style is blocked by the CSP`);
  }
  const web = new URL("../web/", import.meta.url);
  for (const f of readdirSync(web).filter((x) => x.endsWith(".html"))) {
    const html = readFileSync(new URL(f, web), "utf8");
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, `${f}: inline <script>`);
    assert.doesNotMatch(html, /\sstyle=|<style|\son[a-z]+=/i, `${f}: inline style or event handler`);
  }
});

// ---- public JSON allowlist (ArgosX: 13 high findings were internal fields in public JSON) ----
const STORED = {
  schema_version: 1, job_id: "abcd1234", status: "failed", state_version: 7, started_cold: "no",
  repo: { url: "https://github.com/o/r", owner: "Tharun2075", name: "coldstart-fixture-broken", sha: "a".repeat(40), commit_date: "2026-12-12T00:00:00Z" },
  extraction: { provider: "prune", model: "m", attempts: [{ provider: "prune", outcome: "ok", detail: "x" }], rejected: ["rm -rf /"],
    receipt_signature: "0123456789abcdef0123456789", routed_model: "r", cache_hit: false, gateway_provider: "g", latency_ms: 5, readme_url: "https://github.com/o/r/blob/a/README.md" },
  window: { start: "a", end: "b" }, checks: null, batch_id: "bsecret", ip_hash: "deadbeef",
  steps: [{ index: 0, title: "t", command: "npm i", cwd: ".", kind: "command", ready_url: null, status: "failed", exit_code: 1,
    duration_ms: 5, log_tail: "npm error path /home/runner/work/_temp/x\nnpm error A log of this run: /home/coldstart/.npm/_logs/1.log", screenshot: null, ran_in: "/home/coldstart/ws" }],
  first_failure: { index: 0, command: "npm i", exit_code: 1, status: "failed", log: "/home/coldstart/ws/package.json", blame: "readme", reason: "r", evidence: [{ n: 4, text: "npm i" }] },
  machine: "Ubuntu 24.04", final_screenshot: null, run_id: "999", run_attempt: "1", run_url: "https://github.com/Tharun2075/coldstart/actions/runs/999",
  card_url: "https://coldstart.picchess.workers.dev/c/abcd1234", needs_review: false, error: null, created_at: "c", updated_at: "u",
};

test("public card JSON is an allowlist: internal ids, IP-derived data and runner paths never leave", () => {
  const c: any = publicCard(STORED);
  const out = JSON.stringify(c);
  for (const k of ["run_id", "run_attempt", "batch_id", "card_url", "ip_hash", "schema_version", "created_at", "attempts", "rejected", "ran_in", "commit_date"])
    assert.ok(!(k in c) && !out.includes(`"${k}"`), `${k} must not be public`);
  assert.ok(!out.includes("/home/runner") && !out.includes("/home/coldstart"), "runner home paths are scrubbed");
  assert.match(c.steps[0].log_tail, /~\/work\/_temp\/x/);
  assert.equal(c.extraction.receipt_signature.length, 16); // the card shows a prefix only
  assert.deepEqual(Object.keys(c).sort(), ["checks", "coverage", "error", "extraction", "final_screenshot", "first_failure", "inferred", "job_id", "judge_action", "judge_brief", "machine",
    "manifest", "needs_review", "outcome", "proof", "repo", "run_url", "runner_notes", "started_cold", "state_version", "status", "steps", "updated_at", "verdict_reason", "window"]);
  assert.equal(c.outcome, "readme_problem");
  const r: any = publicRow(STORED);
  for (const k of ["card_url", "run_url", "run_id", "machine", "batch_id", "model"]) assert.ok(!(k in r), `row.${k} must not be public`);
  assert.equal(scrubPaths("cd /home/coldstart/ws/app && ls /home/runner"), "cd ~/ws/app && ls ~");
});

test("every response gets the security headers: strict CSP without unsafe-inline, DENY framing, nosniff, referrer, permissions", async () => {
  const r = withSecurityHeaders(new Response("{}", { headers: { "content-type": "application/json" } }));
  const csp = r.headers.get("content-security-policy") ?? "";
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self'(;|$)/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|\*/);
  assert.equal(r.headers.get("x-frame-options"), "DENY");
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.equal(r.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
  assert.match(r.headers.get("permissions-policy") ?? "", /camera=\(\).*geolocation=\(\).*microphone=\(\)/);
  assert.equal(r.headers.get("content-type"), "application/json");
  assert.equal(Object.keys(SECURITY_HEADERS).length >= 5, true);
  // The Worker wraps EVERY route (API, assets, errors) in one place.
  const idx = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  assert.match(idx, /return withSecurityHeaders\(await route\(req, env, ctx\)\);/);
});

test("a gallery document stored before the allowlist is cut to the public row keys on read", async () => {
  const { publicGalleryDoc } = await import("../src/public.ts");
  const doc = publicGalleryDoc({ generated_at: "x", counts: { total: 1 }, rows: [{ job_id: "abcd", repo: "a/b", card_url: "https://x/c/abcd", machine: "m", run_url: "u", model: "q", ip_hash: "h" }] });
  assert.deepEqual(Object.keys(doc.rows[0]).sort(), ["job_id", "judge_action", "outcome", "proof", "repo", "verdict_reason"]);
  assert.equal(doc.rows[0].outcome, "not_verified"); // legacy snapshot row: relabelled, never a verdict
  assert.equal(doc.counts.not_verified, 1);
});

test("every response goes through the Worker (static pages too), so the header wrapper covers the whole site", async () => {
  const { readFileSync } = await import("node:fs");
  const w = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  assert.match(w, /"run_worker_first":\s*true/, "static assets must not bypass withSecurityHeaders");
});

test("runner-internal values (Docker socket, loopback URLs) are scrubbed from public output; the probe line keeps its evidence", async () => {
  const { publicGalleryDoc } = await import("../src/public.ts");
  const p: any = { job_id: "abcd", status: "passed", state_version: 3, repo: { owner: "o", name: "r", url: "https://github.com/o/r", sha: "a".repeat(40) },
    steps: [{ index: 0, kind: "server", status: "passed", command: "curl http://localhost:3000/health", ready_url: "http://localhost:3000/",
      ready_url_hit: "http://127.0.0.1:3000/", http_status: 200, log_tail: "Listening on http://0.0.0.0:3000\nGET http://[::1]:3000/ 200" }],
    error: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?", updated_at: "t" };
  const out = JSON.stringify(publicCard(p));
  assert.doesNotMatch(out, /docker\.sock|unix:\/\/|127\.0\.0\.1|\[::1\]|0\.0\.0\.0/);
  const c = publicCard(p);
  assert.equal(c.proof?.text, "server answered HTTP 200 on the runner's loopback (port 3000)");
  assert.match(String(c.error), /the runner's Docker socket/);
  assert.equal(c.steps[0].command, "curl http://localhost:3000/health", "README commands are shown as written");
  assert.equal(c.steps[0].ready_url, "http://localhost:3000/", "the README's own URL is shown as written");
  // A gallery document frozen before the scrub is cleaned on read.
  const g = publicGalleryDoc({ rows: [{ job_id: "x", repo: "o/r", outcome: "inconclusive_runner", verdict_reason: "x",
    proof: { kind: "server", text: "server answered HTTP 200 at http://127.0.0.1:8080/" },
    first_failure: { command: "docker compose up", line: "permission denied while trying to connect to the docker API at unix:///var/run/docker.sock", reason: "r" } }] });
  assert.doesNotMatch(JSON.stringify(g), /docker\.sock|127\.0\.0\.1/);
  assert.equal(g.rows[0].proof.text, "server answered HTTP 200 on the runner's loopback (port 8080)");
  const row = publicRow(p);
  assert.doesNotMatch(JSON.stringify(row), /127\.0\.0\.1|docker\.sock/);
});
