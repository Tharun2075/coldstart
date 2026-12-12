// SQL helpers used by the Store Durable Object. Kept free of Workers imports so the
// unit tests can run them against node:sqlite with the same SQL.

export interface Sql {
  exec(q: string, ...a: any[]): { toArray(): any[]; rowsWritten: number };
}
export type Window = { start: string; end: string };

const OPEN = `status IN ('waiting','queued','running')`;

/** An open job for the same repo AND the same hackathon window may be reused; a different
 *  window is a different question, so it gets its own job. */
export function findOpenJob(sql: Sql, repo_key: string, w: Window): string | null {
  const r = sql.exec(`SELECT job_id FROM runs WHERE repo_key=? AND ${OPEN}
                      AND json_extract(payload_json,'$.window.start')=? AND json_extract(payload_json,'$.window.end')=?
                      LIMIT 1`, repo_key, w.start, w.end).toArray();
  return r.length ? String(r[0].job_id) : null;
}

/** Reserve n runs of an hourly quota before any GitHub lookup. The key is a visitor's IP hash or
 *  "tok:<hash>" for an organiser token; every key has a limit, the token's is just higher. */
export function reserveQuota(sql: Sql, ip_hash: string, hour: number, n: number, max: number) {
  const r = sql.exec(`SELECT n FROM rate WHERE ip_hash=? AND hour=?`, ip_hash, hour).toArray();
  const used = r.length ? Number(r[0].n) : 0;
  if (used + n > max) return { ok: false as const, left: Math.max(0, max - used) };
  sql.exec(`INSERT INTO rate(ip_hash,hour,n) VALUES(?,?,?) ON CONFLICT(ip_hash,hour) DO UPDATE SET n=n+?`, ip_hash, hour, n, n);
  sql.exec(`DELETE FROM rate WHERE hour < ?`, hour - 24);
  return { ok: true as const, left: Math.max(0, max - used - n) };
}

/** Give back reserved runs that did not become new jobs (rejected URLs, reused open jobs). */
export function refundQuota(sql: Sql, ip_hash: string, hour: number, n: number) {
  if (n > 0) sql.exec(`UPDATE rate SET n=MAX(0,n-?) WHERE ip_hash=? AND hour=?`, n, ip_hash, hour);
}

/** Canonical card compare-and-set keyed owner/repo@sha. base = card version seen at "running"
 *  (0 = no card yet). A stale or racing writer loses: the winning card is kept and flagged. */
export function casCard(sql: Sql, key: string, base: number, job_id: string, cand: string, now: string): boolean {
  const won = base === 0
    ? sql.exec(`INSERT INTO cards(card_key,version,job_id,payload_json,needs_review,updated_at)
                VALUES(?,1,?,?,0,?) ON CONFLICT(card_key) DO NOTHING`, key, job_id, cand, now).rowsWritten > 0
    : sql.exec(`UPDATE cards SET version=version+1, job_id=?, payload_json=?, needs_review=0, updated_at=?
                WHERE card_key=? AND version=?`, job_id, cand, now, key, base).rowsWritten > 0;
  if (!won) sql.exec(`UPDATE cards SET needs_review=1, updated_at=? WHERE card_key=?`, now, key);
  return won;
}

/** Global dispatch budget: runs started this hour across ALL callers (one Durable Object, so one count). */
export function dispatchLeft(sql: Sql, hour: number, max: number): number {
  const r = sql.exec(`SELECT n FROM dispatch WHERE hour=?`, hour).toArray();
  return Math.max(0, max - ((r[0]?.n as number) ?? 0));
}
export function takeDispatch(sql: Sql, hour: number, n: number) {
  if (n <= 0) return;
  sql.exec(`INSERT INTO dispatch(hour,n) VALUES(?,?) ON CONFLICT(hour) DO UPDATE SET n=n+?`, hour, n, n);
  sql.exec(`DELETE FROM dispatch WHERE hour < ?`, hour - 24);
}

/** Measured throughput from real run times: N runners in parallel, each run taking the median
 *  measured time (runner start -> card), capped by the global dispatch budget. */
export function measuredThroughput(durations_ms: number[], active: number, dispatch_cap: number) {
  const d = durations_ms.filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  if (!d.length) return { sample: 0, median_run_s: null, runs_per_hour: null };
  const mid = d.length >> 1;
  const median = d.length % 2 ? d[mid] : (d[mid - 1] + d[mid]) / 2;
  return { sample: d.length, median_run_s: Math.round(median / 1000),
    runs_per_hour: Math.min(dispatch_cap, Math.floor((active * 3600000) / median)) };
}

/** Run times (ms) of the last `limit` finished runs, from the timing the store records. */
export function recentDurations(sql: Sql, limit = 50): number[] {
  return sql.exec(`SELECT json_extract(payload_json,'$.timing.running_at') AS a, json_extract(payload_json,'$.timing.finished_at') AS b
                   FROM runs WHERE status IN ('passed','failed','incomplete','no_quickstart')
                   AND json_extract(payload_json,'$.timing.finished_at') IS NOT NULL
                   ORDER BY created_ms DESC LIMIT ?`, limit).toArray()
    .map((r: any) => Date.parse(String(r.b)) - Date.parse(String(r.a))).filter((x) => Number.isFinite(x) && x > 0);
}
