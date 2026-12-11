#!/usr/bin/env node
// Seed the public gallery from a list of repos, then freeze the finished runs.
//
//   ADMIN_TOKEN=... node scripts/seed-gallery.mjs repos.tsv [--api https://coldstart.picchess.workers.dev]
//
// - repos.tsv: first column repo_url (a header line is skipped); or a plain list, one URL per line.
// - Submits batches of up to 10 with the admin token. The admin token skips only the per-visitor
//   hourly limit; the server still runs at most 4 jobs at once and queues the rest.
// - There is no cron (free plan), so this script polls /api/jobs/{id}: every poll of a waiting job
//   dispatches the next one when a runner slot is free.
// - When every job is finished (or the deadline passes) it calls POST /api/admin/gallery with the
//   finished job ids and writes web/assets/gallery.json, the static copy served if KV is empty.
// - State is kept in scripts/.seed-state.json so a rerun resumes instead of resubmitting.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const API = (args.includes("--api") ? args[args.indexOf("--api") + 1] : "https://coldstart.picchess.workers.dev").replace(/\/$/, "");
const LIST = args.find((a) => !a.startsWith("--") && a !== API);
const TOKEN = process.env.ADMIN_TOKEN;
const STATE = join(here, ".seed-state.json");
const DEADLINE_MS = Number(process.env.SEED_DEADLINE_MIN || 90) * 60000;
const TERMINAL = ["passed", "failed", "incomplete", "no_quickstart", "error"];
if (!TOKEN || !LIST) { console.error("usage: ADMIN_TOKEN=... node scripts/seed-gallery.mjs repos.tsv [--api URL]"); process.exit(2); }

const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const repos = readFileSync(LIST, "utf8").split("\n").map((l) => l.split("\t")[0].trim())
  .filter((u) => /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+$/.test(u));
const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : { batches: [], jobs: {} };
const save = () => writeFileSync(STATE, JSON.stringify(state, null, 2));

// 1. submit batches for repos not yet submitted
const submitted = new Set(state.batches.flatMap((b) => b.repos));
const todo = repos.filter((u) => !submitted.has(u));
for (let i = 0; i < todo.length; i += 10) {
  const chunk = todo.slice(i, i + 10);
  const r = await fetch(`${API}/api/batches`, { method: "POST", headers: auth, body: JSON.stringify({ repos: chunk }) });
  const b = await r.json().catch(() => ({}));
  if (r.status !== 202) { log("batch refused", r.status, b.error); process.exit(1); }
  state.batches.push({ batch_id: b.batch_id, repos: chunk, rejected: b.rejected ?? [] });
  save();
  log(`batch ${b.batch_id}: ${b.jobs} jobs, ${b.rejected?.length ?? 0} rejected -> ${b.batch_url}`);
}

// 2. learn job ids from the batch tables
for (const b of state.batches) {
  const r = await fetch(`${API}/api/batches/${b.batch_id}`);
  const t = await r.json();
  for (const row of t.rows ?? []) state.jobs[row.job_id] = { repo: row.repo, status: row.status };
}
save();

// 3. poll every unfinished job until all are finished or the deadline passes
const t0 = Date.now();
for (;;) {
  const open = Object.entries(state.jobs).filter(([, j]) => !TERMINAL.includes(j.status));
  if (!open.length || Date.now() - t0 > DEADLINE_MS) break;
  for (const [id] of open) {
    const r = await fetch(`${API}/api/jobs/${id}`).catch(() => null);
    if (r?.ok) state.jobs[id].status = (await r.json()).status;
    await sleep(300);
  }
  save();
  const c = {};
  for (const j of Object.values(state.jobs)) c[j.status] = (c[j.status] ?? 0) + 1;
  log(JSON.stringify(c));
  await sleep(20000);
}

// 4. freeze the gallery from finished real runs only
const ids = Object.entries(state.jobs).filter(([, j]) => TERMINAL.includes(j.status) && j.status !== "error").map(([id]) => id);
const g = await fetch(`${API}/api/admin/gallery`, { method: "POST", headers: auth, body: JSON.stringify({ job_ids: ids }) });
const gb = await g.json();
log("gallery", g.status, JSON.stringify(gb.counts ?? gb));
if (g.ok) {
  const doc = await (await fetch(`${API}/api/gallery`, { headers: { "cache-control": "no-cache" } })).text();
  writeFileSync(join(here, "..", "web", "assets", "gallery.json"), doc);
  log("wrote web/assets/gallery.json");
}
