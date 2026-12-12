// Store SQL (CAS, window-aware dedupe, quota) against node:sqlite with the DO's own schema.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { casCard, findOpenJob, measuredThroughput, recentDurations, refundQuota, reserveQuota } from "../src/db.ts";

function db() {
  const d = new DatabaseSync(":memory:");
  d.exec(`CREATE TABLE runs(job_id TEXT PRIMARY KEY, repo_key TEXT NOT NULL, status TEXT NOT NULL, payload_json TEXT NOT NULL);
          CREATE TABLE cards(card_key TEXT PRIMARY KEY, version INTEGER NOT NULL, job_id TEXT NOT NULL,
            payload_json TEXT NOT NULL, needs_review INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);
          CREATE TABLE rate(ip_hash TEXT NOT NULL, hour INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(ip_hash, hour));`);
  const sql = { exec(q: string, ...a: any[]) {
    const st = d.prepare(q);
    if (/^\s*SELECT/i.test(q)) { const rows = st.all(...a); return { toArray: () => rows, rowsWritten: 0 }; }
    const r = st.run(...a); return { toArray: () => [], rowsWritten: Number(r.changes) };
  } };
  return { d, sql };
}
const W1 = { start: "2026-12-11T18:30:00.000Z", end: "2026-12-13T06:30:00.000Z" };
const W2 = { start: "2026-11-01T00:00:00.000Z", end: "2026-11-02T00:00:00.000Z" };

test("CAS: first writer creates v1, a stale writer is rejected and the card is flagged needs_review", () => {
  const { d, sql } = db();
  assert.equal(casCard(sql, "a/b@sha", 0, "j1", '{"v":"first"}', "t1"), true);
  assert.equal(casCard(sql, "a/b@sha", 1, "j2", '{"v":"second"}', "t2"), true);   // saw v1 -> becomes v2
  assert.equal(casCard(sql, "a/b@sha", 1, "j3", '{"v":"stale"}', "t3"), false);   // also saw v1 -> stale
  const row: any = d.prepare("SELECT * FROM cards").get();
  assert.equal(row.version, 2); assert.equal(row.job_id, "j2"); assert.equal(row.payload_json, '{"v":"second"}');
  assert.equal(row.needs_review, 1);
});

test("CAS: two racing first writers (base 0): one wins, the other flags review", () => {
  const { d, sql } = db();
  assert.equal(casCard(sql, "k", 0, "j1", "{}", "t"), true);
  assert.equal(casCard(sql, "k", 0, "j2", "{}", "t"), false);
  assert.equal((d.prepare("SELECT job_id, needs_review FROM cards").get() as any).job_id, "j1");
});

test("dedupe reuses an open job only when the hackathon window matches", () => {
  const { d, sql } = db();
  d.prepare("INSERT INTO runs VALUES(?,?,?,?)").run("j1", "a/b", "running", JSON.stringify({ window: W1 }));
  d.prepare("INSERT INTO runs VALUES(?,?,?,?)").run("j0", "a/b", "passed", JSON.stringify({ window: W2 }));
  assert.equal(findOpenJob(sql, "a/b", W1), "j1");
  assert.equal(findOpenJob(sql, "a/b", W2), null);   // finished job with W2 is not open; different window never reused
  assert.equal(findOpenJob(sql, "x/y", W1), null);
});

test("quota is reserved for the whole batch up front; refused batch reserves nothing; refunds work", () => {
  const { sql } = db();
  assert.deepEqual(reserveQuota(sql, "ip", 1, 10, 12), { ok: true, left: 2 });
  assert.deepEqual(reserveQuota(sql, "ip", 1, 3, 12), { ok: false, left: 2 });
  refundQuota(sql, "ip", 1, 4);
  assert.deepEqual(reserveQuota(sql, "ip", 1, 6, 12), { ok: true, left: 0 });
  assert.equal(reserveQuota(sql, "ip", 1, 1, 12).ok, false);
});

test("organiser token: own budget (40/hour) higher than a visitor's (12/hour), still enforced; next hour resets", () => {
  const { sql } = db();
  assert.equal(reserveQuota(sql, "tok:abc", 1, 40, 40).ok, true);   // a 40-repo batch fits the token budget
  assert.deepEqual(reserveQuota(sql, "tok:abc", 1, 1, 40), { ok: false, left: 0 }); // 41st run this hour refused
  assert.equal(reserveQuota(sql, "ip", 1, 12, 12).ok, true);       // visitors keep their own separate count
  assert.equal(reserveQuota(sql, "ip", 1, 1, 12).ok, false);
  assert.equal(reserveQuota(sql, "tok:abc", 2, 40, 40).ok, true);   // new clock hour
});

test("measured throughput: parallel runners x median real run time, capped by the dispatch budget", () => {
  assert.deepEqual(measuredThroughput([], 4, 60), { sample: 0, median_run_s: null, runs_per_hour: null });
  assert.deepEqual(measuredThroughput([300000, 240000, 600000], 4, 60), { sample: 3, median_run_s: 300, runs_per_hour: 48 });
  assert.equal(measuredThroughput([60000, 60000], 4, 60).runs_per_hour, 60); // 240 possible, budget caps at 60
  // run times come from the store's own timing (running_at -> finished_at) of finished runs only
  const { d, sql } = db();
  d.exec(`ALTER TABLE runs ADD COLUMN created_ms INTEGER NOT NULL DEFAULT 0`);
  const put = (id: string, status: string, timing: any, ms: number) => d.prepare(`INSERT INTO runs(job_id,repo_key,status,payload_json,created_ms) VALUES(?,?,?,?,?)`)
    .run(id, "a/b", status, JSON.stringify({ timing }), ms);
  put("j1", "passed", { running_at: "2026-12-12T08:00:00Z", finished_at: "2026-12-12T08:05:00Z" }, 1);
  put("j2", "failed", { running_at: "2026-12-12T08:00:00Z", finished_at: "2026-12-12T08:03:00Z" }, 2);
  put("j3", "running", { running_at: "2026-12-12T08:00:00Z" }, 3);
  assert.deepEqual(recentDurations(sql).sort(), [180000, 300000]);
});
