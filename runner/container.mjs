// P14: start a repository whose only way to start is a Dockerfile or a compose file. Runs in its own job
// (coldstart-run.yml `container`) that holds nothing worth stealing: `permissions: {}`, no secrets, no OIDC,
// no HMAC. Docker access is root on that VM, so everything this job writes is UNTRUSTED: publish reads its
// one artifact through validateContainer() below and nothing else. Node built-ins only.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readJson } from "./lib.mjs";

export const MAX_ARTIFACT = 8 * 1024;
export const MAX_FIRST_BYTES = 200;
export const COMPOSE_NAMES = ["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"];
const DEFAULT_PORTS = [80, 3000, 5000, 8000, 8080, 8501, 5173, 4200];
const FILE_RE = /^(?:[A-Za-z0-9_][A-Za-z0-9._-]{0,99}\/)?(Dockerfile|compose\.ya?ml|docker-compose\.ya?ml)$/;
const KEYS = ["v", "source", "file", "started", "http_status", "host_port", "first_bytes", "reason"];
const NO_README = /^no README found at this commit$/;
const SKIP_DIRS = new Set(["node_modules", "vendor", "test", "tests", "docs", "examples", "example"]);

/** When the container path applies: a well-formed plan with no README steps (none found, or no README at all)
 *  or a standard-files plan. README steps always win; a blocked README (Shield) or a broken extract never runs. */
export function useContainer(plan) {
  if (!plan || typeof plan !== "object") return false;
  if (typeof plan.owner !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(plan.owner)) return false;
  if (typeof plan.name !== "string" || !/^[A-Za-z0-9._-]{1,100}$/.test(plan.name) || /^\.+$/.test(plan.name)) return false;
  if (typeof plan.sha !== "string" || !/^[0-9a-f]{40}$/.test(plan.sha)) return false;
  if (plan.shield_block) return false;
  if (plan.error && !NO_README.test(String(plan.error))) return false;
  const steps = Array.isArray(plan.steps) ? plan.steps : [];
  return steps.length === 0 || !!plan.inferred;
}

/** Which file to start from, given repo-relative paths: compose before Dockerfile, the root before one folder down. */
export function pickFile(paths) {
  const set = new Set(paths.filter((p) => typeof p === "string" && FILE_RE.test(p)));
  const dirs = ["", ...[...new Set([...set].map((p) => (p.includes("/") ? p.split("/")[0] : "")).filter(Boolean))].sort()];
  for (const d of dirs) {
    if (SKIP_DIRS.has(d.toLowerCase())) continue;
    const pre = d ? `${d}/` : "";
    const compose = COMPOSE_NAMES.find((n) => set.has(pre + n));
    if (compose) return { source: "compose", file: pre + compose };
    if (set.has(`${pre}Dockerfile`)) return { source: "dockerfile", file: `${pre}Dockerfile` };
  }
  return null;
}

const inside = (root, p) => { const r = relative(root, p); return r === "" || (!r.startsWith("..") && !isAbsolute(r)); };
const real = (p) => { try { return realpathSync(p); } catch { return null; } };

/** P15 allowlist. Only these keys may appear in the NORMALISED model (`docker compose config --format json`);
 *  any other key (provider, models, develop, privileged, cap_add, devices, network_mode, pid, secrets, ...) is
 *  refused, so a key Compose adds tomorrow fails closed. `x-*` extension keys are inert and allowed. */
const TOP_KEYS = new Set(["name", "services", "networks", "volumes"]);
const SERVICE_KEYS = new Set(["image", "build", "command", "entrypoint", "environment", "env_file", "ports", "expose",
  "depends_on", "working_dir", "healthcheck", "restart", "volumes", "user", "tmpfs", "labels", "container_name",
  "stdin_open", "tty", "init", "networks", "hostname", "pull_policy", "platform", "stop_signal", "stop_grace_period"]);
const BUILD_KEYS = new Set(["context", "dockerfile", "args", "target"]);
const VOLUME_KEYS = new Set(["type", "source", "target", "read_only", "volume", "bind", "tmpfs", "consistency"]);
const NET_KEYS = new Set(["name", "ipam", "internal", "attachable"]);
const ext = (k) => String(k).startsWith("x-");
const short = (k) => printable(k, 30);
const empty = (v) => v == null || (typeof v === "object" && !Object.keys(v).length);

/** Reasons to refuse a compose file, from `docker compose config --format json` (fully resolved): an ALLOWLIST of
 *  top-level, service, build, volume and network keys, plus binds, env files and build contexts inside the clone.
 *  Each reason reads "compose uses <key>" or "<thing> outside the repository"; the card adds "not run for safety". */
export function composeProblems(cfg, root) {
  const out = [];
  const within = (p, label) => {
    if (typeof p !== "string" || !p) return;
    const abs = isAbsolute(p) ? p : resolve(root, p);
    const r = real(abs) ?? abs;
    if (!inside(root, r)) out.push(`${label} outside the repository`);
  };
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg) || !cfg.services || typeof cfg.services !== "object") return ["no services"];
  for (const k of Object.keys(cfg)) if (!TOP_KEYS.has(k) && !ext(k)) out.push(`compose uses ${short(k)}`);
  for (const [name, s] of Object.entries(cfg.services)) {
    const at = `service ${short(name)}`;
    if (!s || typeof s !== "object" || Array.isArray(s)) { out.push(`${at}: not an object`); continue; }
    for (const k of Object.keys(s)) if (!SERVICE_KEYS.has(k) && !ext(k)) out.push(`compose uses ${short(k)}`);
    for (const v of Array.isArray(s.volumes) ? s.volumes : []) {
      if (!v || typeof v !== "object") { out.push(`${at}: volume entry`); continue; }
      for (const k of Object.keys(v)) if (!VOLUME_KEYS.has(k)) out.push(`compose uses volumes.${short(k)}`);
      const t = v.type ?? "volume";
      if (t === "bind") { if (typeof v.source !== "string" || !v.source) out.push(`${at}: bind mount without a source`); else within(v.source, `${at}: bind mount`); }
      else if (t !== "volume" && t !== "tmpfs") out.push(`compose uses a ${short(t)} mount`);
    }
    for (const f of Array.isArray(s.env_file) ? s.env_file : s.env_file ? [s.env_file] : []) within(typeof f === "string" ? f : f?.path, `${at}: env_file`);
    for (const [n, v] of s.networks && typeof s.networks === "object" && !Array.isArray(s.networks) ? Object.entries(s.networks) : [])
      if (!empty(v) && Object.keys(v).some((k) => k !== "aliases")) out.push(`compose uses networks.${short(n)} options`);
    const b = s.build;
    if (b !== undefined) {
      if (!b || typeof b !== "object") { out.push(`${at}: build is not resolved`); continue; }
      for (const k of Object.keys(b)) if (!BUILD_KEYS.has(k)) out.push(`compose uses build.${short(k)}`);
      if (typeof b.context !== "string" || /^[a-z][a-z0-9+.-]*:\/\//i.test(b.context) || /^[\w.-]+@[\w.-]+:/.test(b.context)) out.push(`${at}: remote build context`);
      else {
        within(b.context, `${at}: build context`);
        if (typeof b.dockerfile === "string") within(isAbsolute(b.dockerfile) ? b.dockerfile : resolve(b.context, b.dockerfile), `${at}: dockerfile`);
      }
    }
  }
  // A custom `name` can point at an existing host object (network "host"/"bridge", a volume): only the project's own cs_* names.
  const ownName = (v) => v.name === undefined || (typeof v.name === "string" && v.name.startsWith("cs_"));
  for (const [n, v] of Object.entries(cfg.volumes ?? {}))
    if (v && (Object.keys(v).some((k) => k !== "name") || !ownName(v))) out.push(`compose uses volume ${short(n)} options`);
  for (const [n, v] of Object.entries(cfg.networks ?? {})) {
    if (!v || typeof v !== "object") continue;
    if (Object.keys(v).some((k) => !NET_KEYS.has(k)) || !empty(v.ipam) || !ownName(v)) out.push(`compose uses network ${short(n)} options`);
  }
  return [...new Set(out)];
}

/** Keys refused on the RAW text too (before `config` reads anything): provider/models run or pull things on the
 *  host, extends/include read other files. Escaped spellings ("\x70rovider") still reach composeProblems. */
export const RAW_KEYS = /(?:^|[\s{,"'-])(provider|models|extends|include)["']?\s*:/m;

/** Before `docker compose config` reads anything: refuse a compose file whose file-reading keys (env_file,
 *  extends/include file or path, label_file) point outside the repository (absolute, ~, $VAR or ..), and any
 *  `..` or /proc or docker.sock at all. `config` resolves env files, so this must run before it. */
export function rawComposeProblems(text) {
  const out = [];
  // An escaped KEY ("\x65nv_file") hides file-reading keys from every textual check below; Compose still reads it.
  if (/["'](?:[^"'\\\n]|\\[^xuUN\n])*\\[xuUN](?:[^"'\\\n]|\\.)*["']\s*:/.test(String(text))) out.push("an escaped key");
  let listKey = null, listIndent = -1;
  const bad = (v) => /^["']?\s*(\/|~|\$)/.test(v) || /(^|[\/"'\s])\.\.([\/"'\s]|$)/.test(v);
  for (const line of String(text).split("\n")) {
    if (/^\s*#/.test(line) || !line.trim()) continue;
    if (/\/proc\b|docker\.sock|\/(?:\.\.)(?:\/|$)|(?:^|[\s"'])\.\.\//.test(line)) { out.push("a path that leaves the repository"); continue; }
    const indent = line.search(/\S/);
    const m = /^\s*(?:-\s+)?(env_file|file|path|include|extends|label_file)\s*:\s*(.*)$/.exec(line);
    if (m) {
      const v = m[2].replace(/\s+#.*$/, "").trim();
      if (v && !v.startsWith("[") && !v.startsWith("{") && bad(v)) out.push(`${m[1]} outside the repository`);
      if (v.startsWith("[") && v.slice(1).split(",").some((x) => bad(x.trim()))) out.push(`${m[1]} outside the repository`);
      listKey = v ? null : m[1]; listIndent = indent;
      continue;
    }
    if (listKey && indent >= listIndent && /^\s*-\s+/.test(line)) {
      if (bad(line.replace(/^\s*-\s+/, "").trim())) out.push(`${listKey} outside the repository`);
      continue;
    }
    if (indent <= listIndent) listKey = null;
  }
  return [...new Set(out)];
}

/** Symlinks inside the clone that point outside it (git can store them); compose would follow them. */
export function outsideLinks(root, limit = 20000) {
  const out = [], stack = [root];
  let seen = 0;
  while (stack.length && seen < limit) {
    const d = stack.pop();
    let ents = [];
    try { ents = readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (++seen > limit) break;
      const p = join(d, e.name);
      if (e.isSymbolicLink()) { const r = real(p); if (!r || !inside(root, r)) out.push(relative(root, p)); }
      else if (e.isDirectory() && e.name !== ".git") stack.push(p);
    }
  }
  return out;
}

/** Clean printable text for the card (no control characters), at most n chars. */
export const printable = (s, n) => String(s ?? "").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, "").slice(0, n);

/** The container artifact, read in the trusted publish job. Returns a clean object or null for anything that is
 *  not exactly what the container job writes: too big, not JSON, extra or missing keys, wrong types, a file name
 *  that is not a Dockerfile/compose file, a port or HTTP code out of range, or "started" without an HTTP code. */
export function validateContainer(text, plan) {
  if (typeof text !== "string" && !Buffer.isBuffer(text)) return null;
  if (Buffer.byteLength(text) > MAX_ARTIFACT) return null;
  let a;
  try { a = JSON.parse(String(text)); } catch { return null; }
  if (!a || typeof a !== "object" || Array.isArray(a)) return null;
  const keys = Object.keys(a);
  if (keys.length !== KEYS.length || !KEYS.every((k) => Object.hasOwn(a, k))) return null;
  if (a.v !== 1 || (a.source !== "dockerfile" && a.source !== "compose") || typeof a.started !== "boolean") return null;
  const m = typeof a.file === "string" ? FILE_RE.exec(a.file) : null;
  if (!m || (a.source === "dockerfile") !== (m[1] === "Dockerfile") || a.file.split("/").some((p) => p === "." || p === "..")) return null;
  const status = a.http_status, port = a.host_port;
  if (status !== null && !(Number.isInteger(status) && status >= 100 && status <= 599)) return null;
  if (port !== null && !(Number.isInteger(port) && port >= 1 && port <= 65535)) return null;
  if (a.started && (status === null || port === null)) return null;
  if (typeof a.first_bytes !== "string" || typeof a.reason !== "string") return null;
  if (!useContainer(plan)) return null; // the plan never asked for a container start
  return { source: a.source, file: a.file, started: a.started, http_status: status, host_port: port,
    first_bytes: printable(a.first_bytes, MAX_FIRST_BYTES), reason: printable(a.reason, 200) };
}

export const label = (source) => (source === "compose" ? "its compose file" : "its Dockerfile");

// ---------------------------------------------------------------------------------------------------------------
// The container job itself (never imported by publish's verdict code paths).

const ENV = { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", HOME: process.env.HOME || "/tmp", DOCKER_BUILDKIT: "1", COMPOSE_PROJECT_NAME: "cs" };
const say = (...a) => console.log("[container]", ...a);

function run(cmd, args, { cwd, seconds }) {
  const r = spawnSync(cmd, args, { cwd, env: ENV, timeout: seconds * 1000, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  const tail = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.trim().split("\n").slice(-3).join(" | ").slice(0, 300);
  return { ok: r.status === 0, timedOut: r.error?.code === "ETIMEDOUT" || r.signal === "SIGTERM", out: r.stdout ?? "", tail };
}

function listFiles(root) {
  const out = [];
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (e.isFile()) out.push(e.name);
    else if (e.isDirectory() && !e.name.startsWith(".")) {
      try { for (const f of readdirSync(join(root, e.name), { withFileTypes: true })) if (f.isFile()) out.push(`${e.name}/${f.name}`); } catch {}
    }
  }
  return out;
}

/** Host ports Docker published on loopback, from `docker port` lines ("8080/tcp -> 127.0.0.1:49153"). */
export function parseDockerPort(text) {
  return [...String(text).matchAll(/^\s*\d+\/tcp -> (?:127\.0\.0\.1|0\.0\.0\.0|\[::\]|\[::1\]|::):(\d{1,5})\s*$/gm)].map((m) => Number(m[1]));
}

/** Host ports from `docker compose ps --format json` (one JSON array, or one object per line). */
export function parseComposePs(text) {
  const rows = [];
  for (const chunk of [String(text).trim(), ...String(text).split("\n")]) {
    try { const j = JSON.parse(chunk); (Array.isArray(j) ? j : [j]).forEach((r) => rows.push(r)); if (chunk === String(text).trim()) break; } catch {}
  }
  const ports = rows.flatMap((r) => (Array.isArray(r?.Publishers) ? r.Publishers : []))
    .filter((p) => Number.isInteger(p?.PublishedPort) && p.PublishedPort > 0 && (p.Protocol ?? "tcp") === "tcp").map((p) => p.PublishedPort);
  return [...new Set(ports)];
}

async function probe(ports, seconds, alive) {
  const end = Date.now() + seconds * 1000;
  let best = null;
  while (Date.now() < end) {
    for (const port of ports) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/`, { redirect: "manual", signal: AbortSignal.timeout(5000) });
        const buf = Buffer.from(await r.arrayBuffer()).subarray(0, 1024);
        const hit = { http_status: r.status, host_port: port, first_bytes: printable(buf.toString("utf8"), MAX_FIRST_BYTES) };
        if (r.status >= 200 && r.status < 400) return hit;
        best ??= hit;
      } catch {}
    }
    if (best && Date.now() > end - seconds * 500) return best; // an answer >= 400 that did not improve in half the window
    if (alive && !alive()) break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  return best;
}

async function startDockerfile(root, file) {
  const dir = dirname(file) === "." ? root : join(root, dirname(file));
  const b = run("docker", ["build", "-t", "cs-app:latest", "-f", join(root, file), dir], { cwd: dir, seconds: 240 });
  if (!b.ok) return { reason: b.timedOut ? "docker build timed out after 4 minutes" : `docker build failed: ${b.tail}` };
  const ins = run("docker", ["image", "inspect", "cs-app:latest", "--format", "{{json .Config.ExposedPorts}}"], { cwd: root, seconds: 30 });
  let exposed = [];
  try { exposed = Object.keys(JSON.parse(ins.out) ?? {}).filter((k) => k.endsWith("/tcp")).map((k) => Number(k.split("/")[0])); } catch {}
  const ports = [...new Set([...exposed, ...DEFAULT_PORTS])].filter((p) => Number.isInteger(p) && p > 0 && p < 65536).slice(0, 12);
  const r = run("docker", ["run", "-d", "--name", "cs-app", "--security-opt", "no-new-privileges", "--pids-limit", "1024",
    ...ports.flatMap((p) => ["-p", `127.0.0.1::${p}`]), "cs-app:latest"], { cwd: root, seconds: 60 });
  if (!r.ok) return { reason: `docker run failed: ${r.tail}` };
  const host = parseDockerPort(run("docker", ["port", "cs-app"], { cwd: root, seconds: 20 }).out);
  const alive = () => run("docker", ["inspect", "-f", "{{.State.Running}}", "cs-app"], { cwd: root, seconds: 10 }).out.trim() === "true";
  const hit = await probe(host, 60, alive);
  if (hit) return hit;
  return { reason: alive() ? "the container runs but no port answered HTTP" : `the container stopped: ${run("docker", ["logs", "--tail", "3", "cs-app"], { cwd: root, seconds: 10 }).tail}` };
}

async function startCompose(root, file) {
  const f = join(root, file), dir = dirname(f);
  const links = outsideLinks(root);
  if (links.length) return { reason: "a symlink in the repository points outside it, not run for safety" };
  const text = readFileSync(f, "utf8");
  const key = RAW_KEYS.exec(text);
  if (key) return { reason: `compose uses ${key[1]}, not run for safety` };
  const raw = rawComposeProblems(text);
  if (raw.length) return { reason: `${raw.slice(0, 3).join("; ")}, not run for safety` };
  // Fixed text on failure: config errors can quote files it read, and only our own words reach the card.
  const c = run("docker", ["compose", "-p", "cs", "-f", f, "config", "--format", "json", "--no-env-resolution"], { cwd: dir, seconds: 30 });
  if (!c.ok) return { reason: "the compose file did not parse (docker compose config failed)" };
  let cfg;
  try { cfg = JSON.parse(c.out); } catch { return { reason: "compose config was not JSON" }; }
  const bad = composeProblems(cfg, root);
  if (bad.length) return { reason: `${bad.slice(0, 3).join("; ")}, not run for safety` };
  const up = run("docker", ["compose", "-p", "cs", "-f", f, "up", "-d", "--build", "--quiet-pull"], { cwd: dir, seconds: 240 });
  if (!up.ok) return { reason: up.timedOut ? "docker compose up timed out after 4 minutes" : `docker compose up failed: ${up.tail}` };
  const ports = parseComposePs(run("docker", ["compose", "-p", "cs", "-f", f, "ps", "--format", "json"], { cwd: dir, seconds: 30 }).out).slice(0, 12);
  if (!ports.length) return { reason: "the compose file publishes no port" };
  return (await probe(ports, 60)) ?? { reason: "no published port answered HTTP" };
}

/** The job body: clone at plan.sha (same git flags as execute.mjs), pick the file, start, probe, write the artifact. */
export async function main(planPath, outPath) {
  const plan = readJson(planPath, null);
  if (!useContainer(plan)) { say("not a container case; nothing to do"); return; }
  const root = realpathSync(mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), "cs-src-")));
  const git = (args, seconds = 120) => run("git", ["-c", "protocol.file.allow=never", ...args], { cwd: root, seconds });
  const ok = git(["init", "-q"]).ok && git(["remote", "add", "origin", `https://github.com/${plan.owner}/${plan.name}.git`]).ok
    && git(["fetch", "-q", "--depth", "1", "--no-recurse-submodules", "origin", plan.sha], 90).ok && git(["checkout", "-q", "FETCH_HEAD"]).ok
    && git(["rev-parse", "HEAD"]).out.trim() === plan.sha;
  if (!ok) { say("clone failed"); return; }
  const pick = pickFile(listFiles(root));
  if (!pick) { say("no Dockerfile or compose file"); return; }
  if (!lstatSync(join(root, pick.file)).isFile() || !inside(root, real(join(root, pick.file)) ?? "/")) { say("file is not a regular file in the repo"); return; }
  say(`starting from ${pick.file}`);
  const got = pick.source === "compose" ? await startCompose(root, pick.file) : await startDockerfile(root, pick.file);
  const art = { v: 1, source: pick.source, file: pick.file, started: Number.isInteger(got.http_status),
    http_status: got.http_status ?? null, host_port: got.host_port ?? null, first_bytes: got.first_bytes ?? "", reason: printable(got.reason ?? "", 200) };
  say(art.started ? `answered HTTP ${art.http_status} on 127.0.0.1:${art.host_port}` : `did not start: ${art.reason}`);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(art));
}

if (import.meta.url === `file://${process.argv[1]}`) await main(process.argv[2], process.argv[3]);
