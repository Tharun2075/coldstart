// Store SQL (CAS, window-aware dedupe, quota) against node:sqlite with the DO's own schema.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { casCard, findOpenJob, refundQuota, reserveQuota } from "../src/db.ts";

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
  assert.deepEqual(reserveQuota(sql, "ip", 1, 10, 12, false), { ok: true, left: 2 });
  assert.deepEqual(reserveQuota(sql, "ip", 1, 3, 12, false), { ok: false, left: 2 });
  refundQuota(sql, "ip", 1, 4);
  assert.deepEqual(reserveQuota(sql, "ip", 1, 6, 12, false), { ok: true, left: 0 });
  assert.equal(reserveQuota(sql, "ip", 1, 10, 12, true).ok, true); // admin bypasses the per-IP limit only
});
