// Store: one SQLite-backed Durable Object that is the source of truth for jobs,
// step events, idempotency, rate limits and the canonical-card compare-and-set.
// A single instance ("global") serialises every write, and transactionSync gives
// all-or-nothing updates. KV only holds read snapshots (see index.ts).
import { DurableObject } from "cloudflare:workers";
import { casCard, findOpenJob, refundQuota, reserveQuota, dispatchLeft, takeDispatch, recentDurations } from "./db";
import { cleanStepEvent, finalBindingError, sanitizeBrief, sanitizeChecks, sanitizeCoverage, verdictOf, inferredNote, TERMINAL } from "./validate";
export { TERMINAL };

/** P18: one time budget. Runner steps get 16 min (runner/execute.mjs JOB_BUDGET_MS); the whole
 *  pipeline (extract 4 + execute 20 + publish 3 min) ends by 27, so we wait 28 before calling a job incomplete. */
export const JOB_TIMEOUT_MS = 28 * 60 * 1000;
const WAIT_TIMEOUT_MS = 3 * 60 * 60 * 1000;
/** Jobs holding a runner. "waiting" jobs are queued here and dispatched by pump() when a slot frees. */
const ACTIVE = `status IN ('queued','running')`;
const OPEN = `status IN ('waiting','queued','running')`;

export interface NewRepo { owner: string; name: string; url: string; job_id: string; card_url: string }

export interface Payload {
  schema_version: 1;
  job_id: string;
  status: string;
  started_cold: string | null; // "yes" | "no" | "unknown" | "not_applicable" | null (verdictOf)
  state_version: number;
  repo: { url: string; owner: string; name: string; sha: string | null; commit_date: string | null };
  extraction: Record<string, unknown> | null;
  coverage?: ReturnType<typeof sanitizeCoverage>;
  inferred?: { from: string; note: string; reason?: string } | null; // P12: plan from the project's standard files, not the README
  runner_notes?: string[]; // P6: what ColdStart changed in the plan and why (clone folder, library setup, README probe page)
  window: { start: string; end: string };
  checks: ReturnType<typeof sanitizeChecks>;
  batch_id: string | null;
  steps: any[];
  first_failure: any | null;
  machine?: string | null;
  /** P14: facts for a judge on grey cards, each with its repo file or "run log" as source (runner/brief.mjs). */
  judge_brief?: ReturnType<typeof sanitizeBrief>;
  /** W3 run manifest: sha256 hex of the README GitHub serves at this commit (trusted publish job). */
  readme_sha256?: string | null;
  /** W3 run manifest: server clock times, recorded by this Store (never sent by the runner). */
  timing?: { dispatched_at?: string; running_at?: string; finished_at?: string };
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
      CREATE TABLE IF NOT EXISTS batches(batch_id TEXT PRIMARY KEY, created_ms INTEGER NOT NULL,
        window_json TEXT NOT NULL, job_ids_json TEXT NOT NULL, rejected_json TEXT NOT NULL, ip_hash TEXT);
      CREATE TABLE IF NOT EXISTS rate(ip_hash TEXT NOT NULL, hour INTEGER NOT NULL,
        n INTEGER NOT NULL, PRIMARY KEY(ip_hash, hour));
      CREATE TABLE IF NOT EXISTS dispatch(hour INTEGER PRIMARY KEY, n INTEGER NOT NULL);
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
    p.started_cold = verdictOf(p).started_cold;
    const sets = ["status=?", "state_version=?", "payload_json=?", "updated_at=?"];
    const vals: any[] = [p.status, p.state_version, JSON.stringify(p), now];
    for (const [k, v] of Object.entries(extra)) { sets.push(`${k}=?`); vals.push(v); }
    this.sql.exec(`UPDATE runs SET ${sets.join(",")} WHERE job_id=?`, ...vals, row.job_id);
    return p;
  }

  private newPayload(r: NewRepo, window: { start: string; end: string }, batch_id: string | null, iso: string): Payload {
    return {
      schema_version: 1, job_id: r.job_id, status: "waiting", started_cold: null, state_version: 1,
      repo: { url: r.url, owner: r.owner, name: r.name, sha: null, commit_date: null },
      extraction: null, window, checks: null, batch_id, steps: [], first_failure: null, final_screenshot: null,
      run_id: null, run_url: null, card_url: r.card_url, needs_review: false, error: null,
      created_at: iso, updated_at: iso,
    };
  }

  /** Reserve per-IP quota BEFORE any GitHub lookup (a batch counts as one run per URL). */
  reserve(ip_hash: string, n: number, max_per_hour: number) {
    return this.ctx.storage.transactionSync(() =>
      reserveQuota(this.sql, ip_hash, Math.floor(Date.now() / 3600000), n, max_per_hour));
  }

  /** Real run times of recent finished runs (for the measured runs-per-hour on /batch). */
  durations() { return recentDurations(this.sql, 50); }

  refund(ip_hash: string, n: number) {
    this.ctx.storage.transactionSync(() => refundQuota(this.sql, ip_hash, Math.floor(Date.now() / 3600000), n));
  }

  /** Create jobs after quota was reserved. New jobs start as "waiting"; pump() dispatches them,
   *  at most max_active at once. An open job for the same repo AND window is reused; unused
   *  reserved quota is refunded. */
  createJobs(a: { repos: NewRepo[]; ip_hash: string; reserved: number;
                  window: { start: string; end: string }; batch_id: string | null; rejected?: unknown[] }) {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      this.expireStale(now);
      const fresh: NewRepo[] = [], ids: string[] = [], dup: boolean[] = [];
      for (const r of a.repos) {
        const d = findOpenJob(this.sql, `${r.owner}/${r.name}`.toLowerCase(), a.window);
        if (d) { ids.push(d); dup.push(true); } else { fresh.push(r); ids.push(r.job_id); dup.push(false); }
      }
      refundQuota(this.sql, a.ip_hash, Math.floor(now / 3600000), a.reserved - fresh.length);
      const payloads: Payload[] = [];
      fresh.forEach((r, i) => {
        const iso = new Date(now + i).toISOString();
        const p = this.newPayload(r, a.window, a.batch_id, iso);
        this.sql.exec(`INSERT INTO runs(job_id,repo_key,status,state_version,payload_json,ip_hash,created_ms,updated_at)
                       VALUES(?,?,?,?,?,?,?,?)`, r.job_id, `${r.owner}/${r.name}`.toLowerCase(), "waiting", 1,
                       JSON.stringify(p), a.ip_hash, now + i, iso);
        payloads.push(p);
      });
      if (a.batch_id)
        this.sql.exec(`INSERT INTO batches VALUES(?,?,?,?,?,?)`, a.batch_id, now, JSON.stringify(a.window),
          JSON.stringify(ids), JSON.stringify(a.rejected ?? []), a.ip_hash);
      return { job_ids: ids, duplicate: dup, payloads };
    });
  }

  /** Move the oldest waiting jobs to "queued" while fewer than max_active hold a runner. The caller
   *  dispatches exactly the returned jobs; the claim is atomic, so no job is dispatched twice. */
  claimWaiting(max_active: number, max_per_hour = Infinity) {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      this.expireStale(now);
      const active = this.one(`SELECT COUNT(*) AS c FROM runs WHERE ${ACTIVE}`)!.c as number;
      // Global abuse budget: at most max_per_hour dispatches per clock hour across all IPs; the rest wait.
      const hour = Math.floor(now / 3_600_000);
      const free = Math.min(max_active - active, dispatchLeft(this.sql, hour, max_per_hour));
      if (free <= 0) return [];
      const rows = this.sql.exec(`SELECT * FROM runs WHERE status='waiting' ORDER BY created_ms LIMIT ?`, free).toArray() as Row[];
      takeDispatch(this.sql, hour, rows.length);
      return rows.map((row) => {
        const p = JSON.parse(row.payload_json) as Payload;
        p.status = "queued";
        p.timing = { ...(p.timing ?? {}), dispatched_at: new Date(now).toISOString() };
        const saved = this.save(row, p, { created_ms: now }); // the 12-min run timer starts at dispatch
        return saved;
      });
    });
  }

  getBatch(batch_id: string) {
    return this.ctx.storage.transactionSync(() => {
      this.expireStale(Date.now());
      const b = this.one(`SELECT * FROM batches WHERE batch_id=?`, batch_id);
      if (!b) return null;
      const ids = JSON.parse(b.job_ids_json) as string[];
      const jobs = ids.map((id) => {
        const row = this.one(`SELECT payload_json, created_ms, status FROM runs WHERE job_id=?`, id);
        if (!row) return null;
        const p = JSON.parse(row.payload_json) as Payload;
        return { payload: p, ahead: row.status === "waiting" ? this.ahead(row.created_ms as number) : 0 };
      });
      return { batch_id, created_at: new Date(b.created_ms as number).toISOString(),
               window: JSON.parse(b.window_json), rejected: JSON.parse(b.rejected_json), jobs };
    });
  }

  private ahead(created_ms: number) {
    return this.one(`SELECT COUNT(*) AS c FROM runs WHERE status='waiting' AND created_ms < ?`, created_ms)!.c as number;
  }

  /** Terminal payloads for a list of jobs (gallery builder). */
  getPayloads(ids: string[]) {
    return ids.map((id) => this.one(`SELECT payload_json FROM runs WHERE job_id=?`, id))
      .filter(Boolean).map((r) => JSON.parse(r!.payload_json) as Payload);
  }

  batchJobIds(batch_id: string) {
    const b = this.one(`SELECT job_ids_json FROM batches WHERE batch_id=?`, batch_id);
    return b ? (JSON.parse(b.job_ids_json) as string[]) : null;
  }

  /** Nonterminal jobs older than the job timeout become incomplete (lazy reconciliation). */
  private expireStale(now: number): Payload[] {
    const out: Payload[] = [];
    const rows = this.sql.exec(
      `SELECT * FROM runs WHERE (${ACTIVE} AND created_ms < ?) OR (status='waiting' AND created_ms < ?)`,
      now - JOB_TIMEOUT_MS, now - WAIT_TIMEOUT_MS).toArray() as Row[];
    for (const row of rows) {
      const p = JSON.parse(row.payload_json) as Payload;
      const never = row.status === "waiting";
      p.status = "incomplete";
      p.error = p.error ?? (never ? "No runner became free within 3 hours; this job never started."
        : "No final result arrived within 28 minutes; the run was marked incomplete.");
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
      const row = this.one(`SELECT payload_json, github_run_id, created_ms, status FROM runs WHERE job_id=?`, job_id);
      if (!row) return null;
      return { payload: JSON.parse(row.payload_json) as Payload, run_id: row.github_run_id as string | null,
               created_ms: row.created_ms as number, expired: expired.some((e) => e.job_id === job_id),
               ahead: row.status === "waiting" ? this.ahead(row.created_ms as number) : 0 };
    });
  }

  /** OIDC-authenticated progress event (already verified by the Worker). Cannot finalise. */
  progress(job_id: string, ev: any) {
    return this.ctx.storage.transactionSync(() => {
      this.expireStale(Date.now()); // the timeout is decided in the same transaction as the write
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
        p.timing = { ...(p.timing ?? {}), running_at: new Date().toISOString() };
        p.repo.sha = ev.source_sha; p.repo.commit_date = ev.commit_date ?? null;
        p.extraction = ev.extraction;
        p.coverage = sanitizeCoverage(ev.coverage);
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
      // A result that arrives after the 12-minute run timer cannot revive the card, even when the
      // timeout has not been read yet: expire first, inside the same transaction as the write.
      this.expireStale(Date.now());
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
      p.coverage = f.coverage !== undefined ? sanitizeCoverage(f.coverage) : (p.coverage ?? null);
      p.checks = f.checks ? sanitizeChecks(f.checks) : p.checks;
      p.inferred = f.inferred && typeof f.inferred.from === "string" ? { from: f.inferred.from.slice(0, 200), note: inferredNote(f.inferred.from.slice(0, 200)),
        ...(typeof f.inferred.reason === "string" ? { reason: f.inferred.reason.slice(0, 200) } : {}) } : null;
      p.runner_notes = Array.isArray(f.runner_notes) ? f.runner_notes.filter((n: unknown) => typeof n === "string").slice(0, 6).map((n: string) => n.slice(0, 300)) : [];
      p.steps = f.steps ?? p.steps;
      p.first_failure = f.first_failure ?? null;
      p.machine = typeof f.machine === "string" ? f.machine.slice(0, 300) : null;
      p.judge_brief = sanitizeBrief(f.judge_brief);
      p.readme_sha256 = typeof f.readme_sha256 === "string" && /^[0-9a-f]{64}$/.test(f.readme_sha256) ? f.readme_sha256 : null;
      p.timing = { ...(p.timing ?? {}), finished_at: new Date().toISOString() };
      p.final_screenshot = f.final_screenshot ?? null;
      p.error = f.error ?? null;
      let review = 0;
      if (p.repo.sha) {
        const key = `${row.repo_key}@${p.repo.sha}`;
        const base = (row.base_card_version as number | null) ?? 0;
        const now = new Date().toISOString();
        const cand = { ...p, state_version: (row.state_version as number) + 1, started_cold: verdictOf(p).started_cold };
        const won = casCard(this.sql, key, base, job_id, JSON.stringify(cand), now);
        if (!won) {
          // Stale or racing writer: casCard kept the winning payload and flagged it for a human.
          review = 1;
          p.needs_review = true;
        }
      }
      const saved = this.save(row, p, { needs_review: review, source_sha: p.repo.sha });
      return { code: 200, payload: saved, cas: review ? "conflict" : "won" };
    });
  }
}
