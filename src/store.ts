// Store: one SQLite-backed Durable Object that is the source of truth for jobs,
// step events, idempotency, rate limits and the canonical-card compare-and-set.
// A single instance ("global") serialises every write, and transactionSync gives
// all-or-nothing updates. KV only holds read snapshots (see index.ts).
import { DurableObject } from "cloudflare:workers";
import { cleanStepEvent, finalBindingError, sanitizeChecks, startedCold, TERMINAL } from "./validate";
export { TERMINAL };

const JOB_TIMEOUT_MS = 12 * 60 * 1000;

export interface Payload {
  schema_version: 1;
  job_id: string;
  status: string;
  started_cold: "yes" | "no" | "incomplete" | null;
  state_version: number;
  repo: { url: string; owner: string; name: string; sha: string | null; commit_date: string | null };
  extraction: Record<string, unknown> | null;
  window: { start: string; end: string };
  checks: ReturnType<typeof sanitizeChecks>;
  batch_id: string | null;
  steps: any[];
  first_failure: any | null;
  final_screenshot: string | null;
  run_id: string | null;
  run_url: string | null;
  card_url: string;
  needs_review: boolean;
  error: string | null;
  created_at: string;
  updated_at: string;
}

type Row = Record<string, any>;

export class Store extends DurableObject {
  sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as any);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS runs(
        job_id TEXT PRIMARY KEY, repo_key TEXT NOT NULL, source_sha TEXT,
        github_run_id TEXT, run_attempt TEXT, status TEXT NOT NULL,
        state_version INTEGER NOT NULL DEFAULT 1, base_card_version INTEGER,
        last_seq INTEGER NOT NULL DEFAULT -1, payload_json TEXT NOT NULL,
        needs_review INTEGER NOT NULL DEFAULT 0, ip_hash TEXT,
        created_ms INTEGER NOT NULL, updated_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS runs_status ON runs(status, created_ms);
      CREATE TABLE IF NOT EXISTS cards(
        card_key TEXT PRIMARY KEY, version INTEGER NOT NULL, job_id TEXT NOT NULL,
        payload_json TEXT NOT NULL, needs_review INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events(
        job_id TEXT NOT NULL, run_id TEXT NOT NULL, run_attempt TEXT NOT NULL,
        seq INTEGER NOT NULL, kind TEXT NOT NULL, at TEXT NOT NULL,
        PRIMARY KEY(job_id, run_id, run_attempt, seq));
      CREATE TABLE IF NOT EXISTS rate(ip_hash TEXT NOT NULL, hour INTEGER NOT NULL,
        n INTEGER NOT NULL, PRIMARY KEY(ip_hash, hour));
    `);
  }

  private one(q: string, ...a: any[]): Row | null {
    const r = this.sql.exec(q, ...a).toArray();
    return r.length ? (r[0] as Row) : null;
  }

  private save(row: Row, p: Payload, extra: Row = {}) {
    const now = new Date().toISOString();
    p.state_version = (row.state_version as number) + 1;
    p.updated_at = now;
    p.started_cold = startedCold(p.status);
    const sets = ["status=?", "state_version=?", "payload_json=?", "updated_at=?"];
    const vals: any[] = [p.status, p.state_version, JSON.stringify(p), now];
    for (const [k, v] of Object.entries(extra)) { sets.push(`${k}=?`); vals.push(v); }
    this.sql.exec(`UPDATE runs SET ${sets.join(",")} WHERE job_id=?`, ...vals, row.job_id);
    return p;
  }

  /** Create a job if rate limit, active cap and dedupe allow it. */
  createJob(a: { job_id: string; repo_url: string; owner: string; name: string; ip_hash: string;
                 card_url: string; max_active: number; max_per_hour: number;
                 window: { start: string; end: string } }) {
    const now = Date.now();
    const repo_key = `${a.owner}/${a.name}`.toLowerCase();
    return this.ctx.storage.transactionSync(() => {
      this.expireStale(now);
      const dup = this.one(
        `SELECT job_id FROM runs WHERE repo_key=? AND status NOT IN (${TERMINAL.map(() => "?").join(",")})`,
        repo_key, ...TERMINAL);
      if (dup) return { ok: true as const, job_id: dup.job_id as string, duplicate: true };
      const hour = Math.floor(now / 3600000);
      const r = this.one(`SELECT n FROM rate WHERE ip_hash=? AND hour=?`, a.ip_hash, hour);
      if (r && (r.n as number) >= a.max_per_hour) return { ok: false as const, error: "rate_limited" };
      const active = this.one(
        `SELECT COUNT(*) AS c FROM runs WHERE status NOT IN (${TERMINAL.map(() => "?").join(",")})`,
        ...TERMINAL)!;
      if ((active.c as number) >= a.max_active) return { ok: false as const, error: "capacity" };
      this.sql.exec(`INSERT INTO rate(ip_hash,hour,n) VALUES(?,?,1)
                     ON CONFLICT(ip_hash,hour) DO UPDATE SET n=n+1`, a.ip_hash, hour);
      this.sql.exec(`DELETE FROM rate WHERE hour < ?`, hour - 24);
      const iso = new Date(now).toISOString();
      const p: Payload = {
        schema_version: 1, job_id: a.job_id, status: "queued", started_cold: null, state_version: 1,
        repo: { url: a.repo_url, owner: a.owner, name: a.name, sha: null, commit_date: null },
        extraction: null, window: a.window, checks: null, batch_id: null, steps: [], first_failure: null, final_screenshot: null,
        run_id: null, run_url: null, card_url: a.card_url, needs_review: false, error: null,
        created_at: iso, updated_at: iso,
      };
      this.sql.exec(`INSERT INTO runs(job_id,repo_key,status,state_version,payload_json,ip_hash,created_ms,updated_at)
                     VALUES(?,?,?,?,?,?,?,?)`, a.job_id, repo_key, "queued", 1, JSON.stringify(p), a.ip_hash, now, iso);
      return { ok: true as const, job_id: a.job_id, duplicate: false, payload: p };
    });
  }

  /** Nonterminal jobs older than the job timeout become incomplete (lazy reconciliation). */
  private expireStale(now: number): Payload[] {
    const out: Payload[] = [];
    const rows = this.sql.exec(
      `SELECT * FROM runs WHERE created_ms < ? AND status NOT IN (${TERMINAL.map(() => "?").join(",")})`,
      now - JOB_TIMEOUT_MS, ...TERMINAL).toArray() as Row[];
    for (const row of rows) {
      const p = JSON.parse(row.payload_json) as Payload;
      p.status = "incomplete";
      p.error = p.error ?? "No final result arrived within 12 minutes; the run was marked incomplete.";
      for (const s of p.steps) if (s.status === "running" || s.status === "pending") s.status = s.status === "running" ? "interrupted" : "not_run";
      out.push(this.save(row, p));
    }
    return out;
  }

  setRun(job_id: string, run_id: string, run_url: string) {
    return this.ctx.storage.transactionSync(() => {
      const row = this.one(`SELECT * FROM runs WHERE job_id=?`, job_id);
      if (!row || row.github_run_id) return null;
      const p = JSON.parse(row.payload_json) as Payload;
      p.run_id = run_id; p.run_url = run_url;
      return this.save(row, p, { github_run_id: run_id });
    });
  }

  failJob(job_id: string, error: string) {
    return this.ctx.storage.transactionSync(() => {
      const row = this.one(`SELECT * FROM runs WHERE job_id=?`, job_id);
      if (!row) return null;
      const p = JSON.parse(row.payload_json) as Payload;
      p.status = "error"; p.error = error;
      return this.save(row, p);
    });
  }

  /** Read live state; applies the timeout reconciliation first. */
  getJob(job_id: string) {
    return this.ctx.storage.transactionSync(() => {
      const expired = this.expireStale(Date.now());
      const row = this.one(`SELECT payload_json, github_run_id, created_ms FROM runs WHERE job_id=?`, job_id);
      if (!row) return null;
      return { payload: JSON.parse(row.payload_json) as Payload, run_id: row.github_run_id as string | null,
               created_ms: row.created_ms as number, expired: expired.some((e) => e.job_id === job_id) };
    });
  }

  /** OIDC-authenticated progress event (already verified by the Worker). Cannot finalise. */
  progress(job_id: string, ev: any) {
    return this.ctx.storage.transactionSync(() => {
      const row = this.one(`SELECT * FROM runs WHERE job_id=?`, job_id);
      if (!row) return { code: 404, error: "unknown job" };
      if (row.github_run_id && String(row.github_run_id) !== String(ev.run_id))
        return { code: 403, error: "run does not belong to this job" };
      if (TERMINAL.includes(row.status)) return { code: 409, error: "job already terminal" };
      const seen = this.one(`SELECT 1 AS x FROM events WHERE job_id=? AND run_id=? AND run_attempt=? AND seq=?`,
        job_id, String(ev.run_id), String(ev.run_attempt), ev.seq);
      if (seen) return { code: 200, duplicate: true };
      if (ev.seq <= (row.last_seq as number)) return { code: 409, error: "sequence not increasing" };
      this.sql.exec(`INSERT INTO events VALUES(?,?,?,?,?,?)`, job_id, String(ev.run_id), String(ev.run_attempt),
        ev.seq, ev.event, new Date().toISOString());
      const p = JSON.parse(row.payload_json) as Payload;
      const extra: Row = { last_seq: ev.seq, github_run_id: String(ev.run_id), run_attempt: String(ev.run_attempt) };
      p.run_id = String(ev.run_id);
      p.run_url = ev.run_url ?? p.run_url;
      let snapshot = false;
      if (ev.event === "running") {
        if (row.status !== "queued") return { code: 409, error: "running already recorded" };
        p.status = "running";
        p.repo.sha = ev.source_sha; p.repo.commit_date = ev.commit_date ?? null;
        p.extraction = ev.extraction;
        p.checks = sanitizeChecks(ev.checks);
        p.steps = (ev.steps ?? []).map((s: any, i: number) => ({ ...s, index: i, status: "pending" }));
        const key = `${row.repo_key}@${ev.source_sha}`;
        const card = this.one(`SELECT version FROM cards WHERE card_key=?`, key);
        extra.source_sha = ev.source_sha;
        extra.base_card_version = card ? card.version : 0;
        snapshot = true;
      } else if (ev.event === "step") {
        const clean = cleanStepEvent(ev, p.steps.length);
        if (typeof clean === "string") return { code: 422, error: clean };
        Object.assign(p.steps[clean.index], clean.fields);
      } else return { code: 422, error: "unknown event" };
      const saved = this.save(row, p, extra);
      return { code: 200, payload: saved, snapshot };
    });
  }

  /** HMAC-authenticated final result; canonical card compare-and-set keyed owner/repo@sha. */
  finalize(job_id: string, f: any) {
    return this.ctx.storage.transactionSync(() => {
      const row = this.one(`SELECT * FROM runs WHERE job_id=?`, job_id);
      if (!row) return { code: 404, error: "unknown job" };
      const bind = finalBindingError(row.github_run_id, row.source_sha, f);
      if (bind) return { code: bind.startsWith("run") ? 403 : 409, error: bind };
      const seen = this.one(`SELECT 1 AS x FROM events WHERE job_id=? AND run_id=? AND run_attempt=? AND seq=?`,
        job_id, String(f.run_id), String(f.run_attempt), 1_000_000);
      if (seen) return { code: 200, duplicate: true, payload: JSON.parse(row.payload_json) };
      if (TERMINAL.includes(row.status)) return { code: 409, error: "job already terminal" };
      this.sql.exec(`INSERT INTO events VALUES(?,?,?,?,?,?)`, job_id, String(f.run_id), String(f.run_attempt),
        1_000_000, "final", new Date().toISOString());
      const p = JSON.parse(row.payload_json) as Payload;
      p.status = f.status;
      p.run_id = String(f.run_id);
      p.run_url = f.run_url ?? p.run_url;
      p.repo.sha = f.source_sha ?? p.repo.sha;
      p.repo.commit_date = f.commit_date ?? p.repo.commit_date;
      p.extraction = f.extraction ?? p.extraction;
      p.checks = f.checks ? sanitizeChecks(f.checks) : p.checks;
      p.steps = f.steps ?? p.steps;
      p.first_failure = f.first_failure ?? null;
      p.final_screenshot = f.final_screenshot ?? null;
      p.error = f.error ?? null;
      let review = 0;
      if (p.repo.sha) {
        const key = `${row.repo_key}@${p.repo.sha}`;
        const base = (row.base_card_version as number | null) ?? 0;
        const now = new Date().toISOString();
        const cand = { ...p, state_version: (row.state_version as number) + 1, started_cold: startedCold(p.status) };
        let won = false;
        if (base === 0) {
          won = this.sql.exec(`INSERT INTO cards(card_key,version,job_id,payload_json,needs_review,updated_at)
                               VALUES(?,1,?,?,0,?) ON CONFLICT(card_key) DO NOTHING`,
                               key, job_id, JSON.stringify(cand), now).rowsWritten > 0;
        } else {
          won = this.sql.exec(`UPDATE cards SET version=version+1, job_id=?, payload_json=?, needs_review=0, updated_at=?
                               WHERE card_key=? AND version=?`, job_id, JSON.stringify(cand), now, key, base).rowsWritten > 0;
        }
        if (!won) {
          // Stale or racing writer: keep the winning payload, flag both for a human.
          this.sql.exec(`UPDATE cards SET needs_review=1, updated_at=? WHERE card_key=?`, now, key);
          review = 1;
          p.needs_review = true;
        }
      }
      const saved = this.save(row, p, { needs_review: review, source_sha: p.repo.sha });
      return { code: 200, payload: saved, cas: review ? "conflict" : "won" };
    });
  }
}
