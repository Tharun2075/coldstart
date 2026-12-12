// Job 2 (UNTRUSTED target code, no secrets): clone the exact SHA as the
// unprivileged `coldstart` user and run each planned step with a cleared
// environment. This process (runner user) keeps the logs and result file;
// target processes cannot read them or this process's environment.
import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { LOG_TAIL, log, progress, readJson, tail } from "./lib.mjs";
import { checkContent } from "./materialize.mjs";
import { APP_DIR } from "./library.mjs";
import { PY_BUILD_FAIL, adaptCommand, noPythonLine, parseProbe, pyProbeCmd, pyRequirementsOf, retryFor } from "./adapt.mjs";

const [planPath, resultPath] = process.argv.slice(2);
const plan = readJson(planPath, {});
const HOME = "/home/coldstart";
const WS = `${HOME}/ws`;
const JOB_BUDGET_MS = 16 * 60 * 1000; // P11: room for one 600 s install plus the rest
const started = Date.now();
// A fresh developer laptop, not a CI box: CI is NOT set (pnpm/yarn would freeze lockfiles),
// per-user bins on PATH (npm -g, go install, pip --user, uv tool, bun), tool dirs from the workflow.
const TOOL_DIRS = String(process.env.CS_TOOL_DIRS || "").split(":").filter((d) => /^\/(opt|usr)\/[\w./+-]+$/.test(d));
const SAFE_ENV = [
  "HOME=" + HOME, "USER=coldstart", "LOGNAME=coldstart", "SHELL=/bin/bash", "LANG=C.UTF-8",
  "PATH=" + [`${HOME}/.npm-global/bin`, `${HOME}/go/bin`, `${HOME}/.local/bin`, `${HOME}/.bun/bin`, `${HOME}/.cargo/bin`,
    ...TOOL_DIRS, "/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"].join(":"),
  "TERM=dumb", "NPM_CONFIG_PREFIX=" + HOME + "/.npm-global", "COREPACK_ENABLE_DOWNLOAD_PROMPT=0",
  "npm_config_update_notifier=false", "NO_UPDATE_NOTIFIER=1",
];
/** P9: connection variables for the throwaway database containers the workflow started (runner/services.mjs);
 *  never a name the runner itself sets (PATH, HOME, ...). */
export const serviceEnvOf = (p) => (Array.isArray(p?.service_env) ? p.service_env : []).filter((e) => typeof e === "string"
  && /^[A-Za-z_][A-Za-z0-9_]{0,63}=[^\0\n]{0,300}$/.test(e) && !SAFE_ENV.some((x) => x.split("=")[0] === e.split("=")[0])
  && !/^(CS_|LD_|BASH_|VIRTUAL_ENV=|SUDO_)/.test(e)).slice(0, 40);
const SERVICE_ENV = serviceEnvOf(plan);
const CWD_MARK = "__CS_CWD__=";
/** Last working directory a step reported (so `cd X` carries over like a terminal); only inside our areas. */
export function carriedCwd(out, fallback) {
  const lines = String(out).split("\n").filter((l) => l.startsWith(CWD_MARK));
  const d = lines.length ? lines[lines.length - 1].slice(CWD_MARK.length).trim() : "";
  return /^\/(home\/coldstart|tmp)(\/[^\0]*)?$/.test(d) && !d.split("/").includes("..") ? d : fallback;
}
const VENV_MARK = "__CS_VENV__=";
/** A Python virtual environment a step activated ("source .venv/bin/activate") stays active for later steps,
 *  like one terminal session; only inside our areas. Empty mark = none active. */
export function carriedVenv(out) {
  const lines = String(out).split("\n").filter((l) => l.startsWith(VENV_MARK));
  const d = lines.length ? lines[lines.length - 1].slice(VENV_MARK.length).trim() : "";
  return /^\/home\/coldstart\/[^\0]+$/.test(d) && !d.split("/").includes("..") ? d : null;
}
/** SAFE_ENV with an active venv: VIRTUAL_ENV set and its bin first on PATH (what bin/activate does). */
/** P12 (RUN1 cause "pip outside a venv"): a fresh laptop user's pip never writes into the shared Python install.
 *  Each job starts inside its own venv that still sees the system packages; a README venv replaces it. */
export const DEFAULT_VENV = `${HOME}/.cs-venv`;
export const uvVenvCmd = (v) => `rm -rf ${DEFAULT_VENV} && uv venv --seed --python ${v} --system-site-packages ${DEFAULT_VENV} && ${DEFAULT_VENV}/bin/python -m pip --version`;
/** P18 fix 3: at most this many runner-fix retries per job, across all steps. */
export const MAX_RETRIES_PER_JOB = 3;
/** One attempt record for a step: the README command as run, or our one retry with its note. */
export function attemptOf(command, exit_code, status, fix) {
  return { command: String(command).slice(0, 300), exit_code: Number.isInteger(exit_code) ? exit_code : null, status, fix: fix ? String(fix).slice(0, 200) : null };
}

/** P14 fix 2: a fresh venv on another Python for the one probe retry; pip only, never setuptools seeding. */
export const freshVenvCmd = (v) => `rm -rf ${DEFAULT_VENV} && uv venv --python ${v} ${DEFAULT_VENV} && uv pip install --python ${DEFAULT_VENV}/bin/python pip && ${DEFAULT_VENV}/bin/python -m pip --version`;
export const DEFAULT_VENV_CMD = `python3 -m venv --system-site-packages ${DEFAULT_VENV} && ${DEFAULT_VENV}/bin/python -m pip --version`;
export function envWithVenv(env, venv) {
  if (!venv) return env;
  return [...env.map((e) => (e.startsWith("PATH=") ? `PATH=${venv}/bin:${e.slice(5)}` : e)), `VIRTUAL_ENV=${venv}`];
}
const stripMark = (out) => String(out).split("\n").filter((l) => !l.startsWith(CWD_MARK) && !l.startsWith(VENV_MARK)).join("\n");

/** A README block line that is only "cd X" stops the step when X is missing, as a reader would stop;
 *  otherwise the next lines ran in the wrong folder and could pass there (P6 hand-check, HackOdisha_3.O). */
export function guardCd(cmd) {
  const lines = String(cmd).split("\n");
  if (lines.length < 2) return String(cmd);
  return lines.map((l) => (/^\s*cd\s+[^;&|<>`$()]+?\s*$/.test(l) ? `${l} || exit $?` : l)).join("\n");
}

/** P18 fix 2: the manifest a one-line command needs (npm -> package.json, pip -r -> that file, ...), or null. */
const MANIFESTS = [
  [/^(?:npm|yarn|pnpm|bun)(?:\s|$)(?!.*(?:\s-g\b|--global|\bcreate\b|\binit\b|\bdlx\b|\bx\s))/, "package.json"],
  [/^go\s+(?:run|build|test|mod|get|generate)\b/, "go.mod"],
  [/^cargo\s/, "Cargo.toml"],
  [/^composer\s/, "composer.json"],
  [/^bundle\s/, "Gemfile"],
  [/^(?:mvn|\.\/mvnw)\s/, "pom.xml"],
  [/^poetry\s+(?:install|run)\b/, "pyproject.toml"],
];
const INSTALL = /^(?:npm\s+(?:install|i|ci)|yarn(?:\s+install)?|pnpm\s+(?:install|i)|bun\s+install|composer\s+install|bundle(?:\s+install)?|poetry\s+install|go\s+mod\s+download|pip3?\s+install|python3?\s+-m\s+pip\s+install)\s*(?:$|\s-)/;
export function manifestOf(cmd) {
  const c = String(cmd ?? "").trim();
  const req = /^(?:pip3?|python3?\s+-m\s+pip)\s+install\s+(?:.*\s)?-r\s+([\w.-]+)\s*$/.exec(c);
  if (req) return req[1];
  for (const [re, file] of MANIFESTS) if (re.test(c)) return file;
  return null;
}
/** P18 fix 2: a one-line step whose manifest is missing in the current folder runs in the ONE subfolder that has it
 *  (a README that forgot `cd client`); an install with the manifest in several subfolders (frontend/ + backend/)
 *  installs each in its own folder, at most 4. Otherwise the command runs unchanged. The carried folder is not moved. */
export function inManifestDir(cmd) {
  const c = String(cmd ?? "").trim();
  if (!c || c.includes("\n") || /(^|[\s;&|(])cd\s/.test(c)) return cmd;
  const m = manifestOf(c);
  if (!m) return cmd;
  const many = INSTALL.test(c) ? `elif [ "$__cs_n" -gt 1 ]; then __cs_rc=0; while IFS= read -r __cs_d; do echo "[coldstart] no ${m} here; installing in $__cs_d/"; ( cd "$__cs_d" && ${c} ) || __cs_rc=$?; done <<< "$(printf '%s\n' "$__cs_ds" | head -n 4)"; (exit $__cs_rc); ` : "";
  return `if [ -e ${m} ]; then ${c}; else __cs_ds=$(find . -mindepth 2 -maxdepth 2 -name ${m} -not -path '*/node_modules/*' -not -path './.*' 2>/dev/null | sed 's|^\\./||; s|/[^/]*$||' | sort); __cs_n=$(printf '%s\n' "$__cs_ds" | grep -c .); `
    + `if [ "$__cs_n" -eq 1 ]; then echo "[coldstart] no ${m} here; ran in $__cs_ds/, the one subfolder that has it"; ( cd "$__cs_ds" && ${c} ); ${many}else ${c}; fi; fi`;
}

/** P14 fix 1: npm writes the ERESOLVE detail to its own debug log (~/.npm/_logs), not always to the step output.
 *  Reads only logs written during this step (`minutes` back), a few matching lines, each cut short. */
export function npmLogCmd(minutes) {
  const m = Math.max(1, Math.min(120, Math.ceil(Number(minutes) || 1)));
  return `find "$HOME/.npm/_logs" -maxdepth 1 -name '*-debug-0.log' -mmin -${m} 2>/dev/null | xargs -r ls -t 2>/dev/null | head -n 1 | xargs -r tail -c 200000 | grep -i -m 3 eresolve | cut -c1-300`;
}
/** The "packageManager" field of a package.json text ("pnpm@8.15.4+sha512..."), or null. */
export function packageManagerOf(text) {
  try { const pm = JSON.parse(String(text ?? ""))?.packageManager; return typeof pm === "string" ? pm.slice(0, 200) : null; } catch { return null; }
}

/** P19: repo output may print our "[coldstart]" marker to forge a runner note (blame.mjs reads one). Every copy is
 *  renamed "[repo]" except the folder notes our own inManifestDir wrapper echoes; runner notes are added after this. */
export function defangMarks(text) {
  return String(text ?? "").replace(/\[coldstart\]/g, (m, i, s) =>
    (i === 0 || s[i - 1] === "\n") && /^\[coldstart\] no [\w.-]+ here; (?:ran in |installing in )/.test(s.slice(i, i + 200)) ? m : "[repo]");
}

/** P19: the compile-error latch over the whole stream: a 400-char overlap catches an error split across chunks;
 *  once set it is never cleared (a later "compiled successfully" does not undo a fatal error). */
export function latchFatal(st, chunk) {
  if (!st.fatal) {
    const e = compileErrorIn(st.tail.slice(-400) + chunk);
    if (e) { st.error = e; st.fatal = true; }
  }
  st.tail = (st.tail + chunk).slice(-400);
  return st;
}

/** Run a shell command as `coldstart` with a cleared environment; returns {code, out, timedOut}. */
function runAs(cmd, cwd, timeoutMs, { background = false, venv = null } = {}) {
  const child = spawn("/usr/bin/sudo", ["-n", "-u", "coldstart", "-H", "/usr/bin/env", "-i", ...envWithVenv([...SAFE_ENV, ...SERVICE_ENV], venv),
    `CS_CWD=${cwd}`, `CS_CMD=${cmd}`, "/bin/bash", "-c",
    `cd "$CS_CWD" && eval "$CS_CMD"; __cs_rc=$?; printf '\\n${CWD_MARK}%s\\n${VENV_MARK}%s\\n' "$PWD" "\${VIRTUAL_ENV:-}"; exit $__cs_rc`],
    { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  const fatal = { tail: "", error: null, fatal: false };
  // P18: the kept output is a 32 KB tail, so a compile error printed early would scroll away: latch it while streaming.
  const add = (d) => { const t = d.toString("utf8"); latchFatal(fatal, t); out = tail(out + t, LOG_TAIL * 2); };
  child.stdout.on("data", add);
  child.stderr.on("data", add);
  const done = new Promise((resolve) => {
    let timedOut = false;
    const t = background ? null : setTimeout(() => { timedOut = true; killAll(); }, timeoutMs);
    child.on("close", (code, signal) => { if (t) clearTimeout(t); resolve({ code: code ?? (signal ? 137 : 1), timedOut }); });
  });
  return { child, done, output: () => defangMarks(out), buildError: () => fatal.error };
}

/** Write a materialize step's README bytes as `coldstart`, inside the work folder, never over an existing file or link.
 *  The bytes are re-checked against the plan's sha256 first and the written file is hashed again after. */
export const WRITE_SCRIPT = `set -e
cd -- "$CS_DIR"
d=$(dirname -- "$CS_PATH")
mkdir -p -- "$d"
real=$(realpath -e -- "$d")
case "$real/" in "$CS_WS"/*) ;; *) echo "refused: $CS_PATH would be outside the work folder"; exit 3;; esac
if [ -e "$CS_PATH" ] || [ -L "$CS_PATH" ]; then echo "refused: $CS_PATH already exists in the repository; not overwritten"; exit 4; fi
set -o noclobber
cat > "$CS_PATH"
sha256sum -- "$CS_PATH" | cut -c1-64`;

async function writeFileAs(s, cwd) {
  const c = checkContent(s);
  if (c.error) return { code: 2, out: `refused: ${c.error}` };
  // The checkout, or the fresh project a ColdStart setup step made for a library's example (runner/library.mjs).
  const root = [WS, APP_DIR].find((r) => cwd === r || cwd.startsWith(r + "/"));
  if (!root) return { code: 3, out: "refused: the current folder is outside the work folder" };
  const child = spawn("/usr/bin/sudo", ["-n", "-u", "coldstart", "-H", "/usr/bin/env", "-i", ...SAFE_ENV,
    `CS_DIR=${cwd}`, `CS_PATH=${s.path}`, `CS_WS=${root}`, "/bin/bash", "-c", WRITE_SCRIPT], { stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });
  child.stdin.end(c.bytes);
  const code = await new Promise((r) => child.on("close", (k) => r(k ?? 1)));
  const got = out.trim().split("\n").pop();
  if (code === 0 && got !== s.sha256) return { code: 5, out: `${out}\nrefused: written file hash ${got} differs from the README's ${s.sha256}` };
  if (code !== 0) return { code, out };
  const [a, z] = s.readme_lines;
  return { code: 0, out: `wrote ${s.path} from README lines ${a}–${z} (${c.bytes.length} bytes, sha256 ${s.sha256.slice(0, 12)})` };
}

function killAll() {
  spawnSync("/usr/bin/sudo", ["-n", "/usr/bin/pkill", "-KILL", "-u", "coldstart"]);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loopbackVariants(url) {
  const u = new URL(url);
  const hosts = ["127.0.0.1", "localhost", "[::1]"];
  return [url, ...hosts.filter((h) => h !== u.hostname).map((h) => `${u.protocol}//${h}:${u.port}${u.pathname}`)];
}

/** A dev server's own "ready" line (Next.js "Ready in", Vite/Next "Local: http://…", "listening on …") and the
 *  loopback port it names. It only extends how long we keep probing; it is never a pass by itself. */
export function readySignal(out) {
  const text = String(out ?? "").replace(/\x1b\[[0-9;]*m/g, "");
  const ready = /\bReady in\b|\bLocal:\s+https?:\/\/|\blisten(?:ing)? (?:on|at)\b|\b(?:server|app|api|backend)\b[^\n]{0,30}\b(?:running|started|listening|live)\b|\brunning (?:on|at) (?:port|https?:)/i.test(text);
  if (!ready) return { ready: false, port: null };
  const m = text.match(/\bLocal:\s+https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})/i)
    || text.match(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})/i)
    || text.match(/\blisten(?:ing)? (?:on|at)\b[^\n]*?(?:port\s+|:)(\d{2,5})\b/i)
    || text.match(/\b(?:running|started|listening|live)\b[^\n]*?\bport\s*[:=]?\s*(\d{2,5})\b/i);
  const port = m ? Number(m[1]) : null;
  return { ready: true, port: port && port > 0 && port < 65536 ? port : null };
}

/** P11: install commands get 600 s (a cold npm install of a big app is slow); everything else keeps its limit. */
const INSTALL_CMD = /(?:^|&&|;|\n)\s*(?:(?:npm|pnpm|bun)\s+(?:install|i|ci)\b|yarn(?:\s+install)?\s*(?:$|&&|;|\n|--)|(?:python3?\s+-m\s+)?pip3?\s+install\b|(?:poetry\s+install|poetry\s+sync|uv\s+sync|uv\s+pip\s+install)\b|go\s+mod\s+(?:download|tidy)\b|cargo\s+build\b)/m;
export const INSTALL_LIMIT_S = 600;
export function stepLimitSeconds(command, seconds) {
  const t = Number.isFinite(seconds) && seconds > 0 ? seconds : 120;
  return INSTALL_CMD.test(String(command ?? "")) ? Math.max(t, INSTALL_LIMIT_S) : t;
}

/** P11: a plain command that starts an app (`node index.js`, `python app.py`, `go run`, `npm start`) is watched
 *  like a server: if it opens a port that answers HTTP below 500, that is the proof. Tests and builds are never. */
const RUN_CMD = /^(?:node|nodemon|ts-node|tsx|deno\s+run|bun\s+(?:run\s+)?(?:start|dev|index|server|app)|python3?\s+(?!-m\s+(?:pytest|unittest|pip)\b)\S+\.py|python3?\s+-m\s+(?:flask|uvicorn|http\.server|streamlit)|flask\s+run|uvicorn|gunicorn|streamlit\s+run|go\s+run|cargo\s+run|php\s+(?:-S|artisan\s+serve)|rails\s+s(?:erver)?|java\s+-jar|(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:start|dev|serve|server))\b/;
export function looksLikeRun(command) {
  const last = String(command ?? "").split("\n").map((l) => l.trim()).filter(Boolean).pop() ?? "";
  return RUN_CMD.test(last.replace(/^(?:\w+=\S*\s+)+/, "")) && !/\b(?:test|jest|vitest|mocha|pytest|build|lint)\b/.test(last);
}

/** P11: listening TCP ports of the given pids from `ss -ltnpH` output (`users:(("node",pid=12,fd=20))`). */
export function parseSsPorts(text, pids) {
  const out = [];
  for (const line of String(text ?? "").split("\n")) {
    const local = line.trim().split(/\s+/)[3] ?? "";
    const port = Number(/:(\d{1,5})$/.exec(local)?.[1]);
    if (!(port > 0 && port < 65536)) continue;
    const owned = [...line.matchAll(/pid=(\d+)/g)].some((m) => pids.has(Number(m[1])));
    if (owned && !out.includes(port)) out.push(port);
  }
  return out;
}
/** P19: listening ports of the given pids from `lsof -Fpn` output (a `p<pid>` line, then `n<addr>:<port>` lines). */
export function parseLsofPorts(text, pids) {
  const out = [];
  let pid = 0;
  for (const line of String(text ?? "").split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    const port = line.startsWith("n") ? Number(/:(\d{1,5})$/.exec(line)?.[1]) : 0;
    if (port > 0 && port < 65536 && pids.has(pid) && !out.includes(port)) out.push(port);
  }
  return out;
}
function pidsOf(user) { // null when pgrep itself failed (exit 1 = no process, a real answer)
  const r = spawnSync("pgrep", ["-u", user], { encoding: "utf8" });
  return r.error || r.status > 1 ? null : new Set(String(r.stdout ?? "").split("\n").map(Number).filter((n) => n > 0));
}
/** Ports the given processes listen on right now; null when neither ss nor lsof could tell. */
function portsOf(pids) {
  if (!pids) return null;
  if (!pids.size) return [];
  const ss = spawnSync("sudo", ["-n", "ss", "-ltnpH"], { encoding: "utf8", timeout: 5000 });
  if (ss.status === 0) return parseSsPorts(ss.stdout, pids);
  const lsof = spawnSync("sudo", ["-n", "lsof", "-nP", "-iTCP", "-sTCP:LISTEN", "-u", "coldstart", "-a", "-Fpn"], { encoding: "utf8", timeout: 5000 });
  return lsof.status === 0 ? parseLsofPorts(lsof.stdout, pids) : null;
}
/** P19: `pgrep -u coldstart` is user-wide: it also lists a child an earlier step left behind (killAll can miss one
 *  that is mid-fork). So each step snapshots the pids and ports before it starts, and only pids new since then count. */
function stepBaseline() {
  const pids = pidsOf("coldstart");
  return { pids, ports: portsOf(pids) ?? [] };
}
function stepPids(base) {
  const now = pidsOf("coldstart");
  return now && base.pids ? new Set([...now].filter((p) => !base.pids.has(p))) : null;
}
/** Ports this step's own (new) processes are listening on right now; null when no tool could tell. */
function listeningPorts(base) {
  const ports = portsOf(stepPids(base));
  return ports && ports.filter((p) => !base.ports.includes(p)).slice(0, 6);
}
/** accept() for one probe() call: the URL's port must belong to this step (ports read once per call). */
function ownedBy(base) {
  const owned = listeningPorts(base), port = (u) => Number(new URL(u).port || 80);
  const accept = (u) => creditedPort(port(u), owned, base.ports);
  accept.stale = (u) => base.ports.includes(port(u));
  return accept;
}
/** P19: why nothing counted although something listened: an off-machine redirect, or only a stale port. */
function probeNote(seen) {
  if (seen.offhost) return `the page redirected off this machine (${seen.offhost}); not a local page`.slice(0, 200);
  return seen.stale ? `only a port that was open before this step was listening (${seen.stale}); not this step's server`.slice(0, 200) : null;
}

/** Same path on another port, every loopback host. */
export function portVariants(url, port) {
  const u = new URL(url);
  return ["127.0.0.1", "localhost", "[::1]"].map((h) => `${u.protocol}//${h}:${port}${u.pathname}`);
}

/** Extra wait after a ready line: up to 60 s more, never past the job budget. */
export const READY_GRACE_MS = 60000;
export function serverDeadline(t0, limit, readyAt, remaining) {
  const base = t0 + limit;
  return readyAt === null ? base : Math.min(Math.max(base, readyAt + READY_GRACE_MS), t0 + remaining);
}

/** `seen.error` keeps the last HTTP >= 500 answer: a server that answers 500 until the deadline is an app error, not a time limit. */
/** P19: a redirect is followed only while it stays on loopback (up to 3 hops) and the final status counts; one that
 *  leaves the machine is not ready (`seen.offhost`). `accept(url)` refuses a port this step did not open (`seen.stale`).
 *  A hit below 300 carries its body (first 200 KB) so a static server's unbuilt index.html can be spotted. */
const LOOPBACK = ["127.0.0.1", "localhost", "[::1]"];
export function offHost(location, base) {
  try { return !LOOPBACK.includes(new URL(location, base).hostname); } catch { return true; }
}
export const MAX_HOPS = 3, BODY_CAP = 200 * 1024;
async function bodyOf(r) {
  if (!r.body) return "";
  const reader = r.body.getReader(), parts = [];
  let n = 0;
  try {
    while (n < BODY_CAP) { const { done, value } = await reader.read(); if (done) break; parts.push(value); n += value.length; }
  } catch { /* partial body is enough */ }
  reader.cancel().catch(() => {});
  return Buffer.concat(parts).subarray(0, BODY_CAP).toString("utf8");
}
export async function probe(urls, seen = {}, accept = () => true) {
  for (const u of urls) {
    if (!accept(u)) { if (accept.stale?.(u)) seen.stale = u; continue; }
    try {
      let at = u, r = null;
      for (let hop = 0; ; hop++) {
        r = await fetch(at, { signal: AbortSignal.timeout(3000), redirect: "manual" });
        const loc = r.status >= 300 && r.status < 400 ? r.headers.get("location") : null;
        if (!loc) break;
        r.body?.cancel().catch(() => {});
        if (offHost(loc, at)) { seen.offhost = new URL(loc, at).href.slice(0, 200); r = null; break; }
        if (hop >= MAX_HOPS) break;
        at = new URL(loc, at).href;
      }
      if (!r) continue;
      if (r.status < 500) return { url: u, status: r.status, body: r.status < 300 ? await bodyOf(r) : "" };
      seen.error = { url: u, status: r.status };
    } catch { /* not up yet */ }
  }
  return null;
}

/** P19: a static file server answering with the repo's source index.html (Vite/CRA/templated) shows no app. */
export const UNBUILT_NOTE = "the page is the unbuilt source index.html; it needs a build step";
export const staticServerCmd = (cmd) => /(?:^|[\s;&|])(?:python3?\s+-m\s+(?:http\.server|SimpleHTTPServer)|(?:npx\s+(?:-y\s+)?)?serve(?:\s|$)|(?:npx\s+(?:-y\s+)?)?http-server\b|php\s+-S\b)/m.test(String(cmd ?? ""));
export const unbuiltPage = (body) => /<script\b[^>]*\btype=["']?module["']?[^>]*\bsrc=["']?\/src\/|<script\b[^>]*\bsrc=["']?[^"'\s>]+\.(?:tsx|jsx|ts)["'\s>]|%PUBLIC_URL%|\{\{[^}]*\}\}/i.test(String(body ?? ""));

/** P19: a port counts only if a process of this step opened it. `owned` = ports of this step's pids (null when no
 *  tool could tell); without that, a port already listening before the step began is a stale child and never counts. */
export function creditedPort(port, owned, pre) {
  return Array.isArray(owned) ? owned.includes(port) : !pre.includes(port);
}

/** P18: the bundler's own words that the page is an error overlay, not the app. Same rules as src/validate.ts
 *  compileErrorText (test/p18-safety.test.ts keeps them in step). */
export function compileErrorIn(text) {
  const t = stripMark(String(text ?? ""));
  const m = /compiled with (\d+) errors?/i.exec(t);
  if (m && Number(m[1]) > 0) return `the build reported ${m[1]} compile error${m[1] === "1" ? "" : "s"}`;
  if (/Failed to compile/.test(t)) return "the build said \"Failed to compile\"";
  if (/\[vite\] Internal server error|\[plugin:vite:[\w-]+\]/.test(t)) return "the vite dev server reported an internal error";
  if (/Build failed with \d+ errors?|\u2718 \[ERROR\]/.test(t)) return "the bundler reported a build error";
  if (/Module not found: (?:Error|Can't resolve)/.test(t)) return "the build could not resolve a module";
  return null;
}

/** P18: a server proves itself only if it still answers below 400 a few seconds after the first hit. */
export const RECHECK_MS = 3000;
async function confirmServer(s, hit, run) {
  await sleep(1500);
  s.screenshot = await screenshot(hit.url);
  if (!s.screenshot) s.screenshot_unavailable = true;
  await sleep(RECHECK_MS);
  const again = await probe([hit.url]);
  s.recheck_status = again ? again.status : null;
  s.still_up = !!again && again.status >= 200 && again.status < 400;
  const ce = run.buildError() || compileErrorIn(run.output());
  if (ce) s.compile_error = ce;
  log(`  second probe: ${again ? `HTTP ${again.status}` : "no answer"}${ce ? `; ${ce}` : ""}`);
}

/** Screenshot in a separate process as `coldstart`, cleared env, Chrome sandbox on (runner/shot.mjs). */
async function screenshot(url) {
  const run = runAs(`node /opt/cs-shot/shot.mjs "$CS_URL"`.replace('"$CS_URL"', `'${url.replace(/'/g, "")}'`), "/tmp", 60000);
  await run.done;
  const line = run.output().trim().split("\n").filter((l) => l.startsWith("{")).pop() || "{}";
  try {
    const r = JSON.parse(line);
    if (r.ok && /^data:image\/jpeg;base64,/.test(r.data) && r.data.length <= 400 * 1024) return r.data;
    log("screenshot failed:", r.error || "no image");
  } catch (e) { log("screenshot output unreadable:", e.message); }
  return null;
}

/** Deterministic one-line suggestions for common first-run failures. */
export function suggest(step, logText, prevSteps) {
  const installed = prevSteps.some((s) => /\b(npm (ci|i|install)|yarn( install)?$|pnpm (i|install)|bun install)\b/.test(s.command));
  if (/(command not found|not found|Cannot find module|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND)/i.test(logText) &&
      /\b(npm|npx|yarn|pnpm|vite|next|node)\b/.test(step.command) && !installed)
    return "Dependencies were never installed: add `npm install` (or `npm ci`) before this step in the README.";
  if (/ENOENT.*package\.json|Could not read package\.json/i.test(logText))
    return "No package.json in this folder: the README step probably needs a `cd <subfolder>` first.";
  if (/ModuleNotFoundError|No module named/i.test(logText))
    return "A Python package is missing: add `pip install -r requirements.txt` (or the package) before this step.";
  if (/EADDRINUSE|address already in use/i.test(logText)) return "The port is already in use; the README should name a free port.";
  if (/Missing script/i.test(logText)) return "package.json has no such script: the README command does not match package.json.";
  if (/(permission denied)/i.test(logText)) return "A file needs execute permission or the step expects root; the README should say so.";
  if (/(API[_ ]?KEY|token|credentials?)/i.test(logText) && /(missing|required|not set|undefined)/i.test(logText))
    return "The step needs a secret or API key the README does not explain how to provide.";
  return null;
}

async function main() {
  const result = { job_id: plan.job_id, sha: plan.sha, steps: [], final_screenshot: null, status: null, error: null };
  const save = () => writeFileSync(resultPath, JSON.stringify(result), { mode: 0o600 });
  let seq = 10;
  const steps = (plan.steps || []).map((s, i) => ({ ...s, index: i, status: "not_run", exit_code: null, duration_ms: null, log_tail: "" }));
  result.steps = steps;
  save();
  if (plan.error || !/^[0-9a-f]{40}$/.test(plan.sha || "")) { result.status = "incomplete"; result.error = plan.error || "no SHA"; save(); return; }
  if (!steps.length) { result.status = "no_quickstart"; save(); return; }

  // Record the machine as the target user sees it, before any target code runs.
  const m = runAs(`echo "Ubuntu $(. /etc/os-release; echo $VERSION_ID) + Node $(node -v | tr -d v) (npm $(npm -v); pnpm $(pnpm -v 2>/dev/null || echo none) and yarn $(yarn -v 2>/dev/null || echo none) via corepack), bun $(bun -v 2>/dev/null || echo none), Python $(python3 -V 2>&1 | cut -d' ' -f2) + uv $(uv -V 2>/dev/null | cut -d' ' -f2), Go $(go env GOVERSION 2>/dev/null | tr -d go), Docker CLI (no daemon for repo code)"`, HOME, 90000);
  await m.done;
  result.machine = stripMark(m.output()).trim().split("\n").filter((l) => l.startsWith("Ubuntu")).pop() || null;
  log("machine:", result.machine);
  save();

  // Clone exactly the extracted SHA, as the target user.
  const clone = runAs(
    `mkdir -p ${WS} && cd ${WS} && git init -q && git remote add origin https://github.com/${plan.owner}/${plan.name}.git && git -c protocol.file.allow=never fetch -q --depth 1 --no-recurse-submodules origin ${plan.sha} && git checkout -q FETCH_HEAD && git rev-parse HEAD`, HOME, 120000);
  const cr = await clone.done;
  const head = stripMark(clone.output()).trim().split("\n").pop();
  if (cr.code !== 0 || head !== plan.sha) {
    result.status = "incomplete";
    result.error = `Clone of ${plan.sha} failed: ${tail(clone.output(), 2000)}`;
    save(); return;
  }
  // P14 judge brief: lines of tracked source (no vendored or built files). Read-only, 30 s cap; omitted on any doubt.
  const loc = runAs(`git ls-files -z | grep -zE '\\.(m?[jt]sx?|cjs|py|go|rs|java|kt|swift|dart|rb|php|cs|cpp|cc|c|h|sol|vue|svelte|html|css|scss)$' | grep -zvE '(^|/)(node_modules|vendor|dist|build)/|\\.min\\.js$' | xargs -0 -r cat -- 2>/dev/null | wc -l`, WS, 30000);
  const lr = await loc.done;
  const locN = Number(stripMark(loc.output()).trim().split("\n").pop());
  if (lr.code === 0 && Number.isInteger(locN) && locN > 0) result.code_loc = locN;

  let failed = false;
  let cur = WS; // carried working directory, like one terminal session
  let venv = null; // carried Python venv, same idea
  // P13: what ColdStart changed to fit the runner (shown on the card).
  result.adaptations = [];
  const note = (n) => { if (n && !result.adaptations.includes(n)) result.adaptations.push(n); };
  const pin = /^3\.(?:8|9|10|11)$/.test(plan.python_pin?.version ?? "") ? plan.python_pin : null;
  // P17 fix 3: the workflow put the repo's Node first on the PATH (a toolcache node dir in CS_TOOL_DIRS).
  const nodeDir = TOOL_DIRS.find((d) => /\/node\/(\d+)\.[\d.]+\/x64\/bin$/.test(d));
  if (nodeDir && plan.node_pin) note(`used Node ${/\/node\/(\d+)\./.exec(nodeDir)[1]} from ${plan.node_pin.from}`);
  // P18 fix 3: retries are bounded per job; each retried step keeps its README attempt and our retry apart.
  let retriesLeft = MAX_RETRIES_PER_JOB;
  let pyProbed = false; // P14 fix 2: the repo's own Python pin wins; the wheel probe runs at most once
  if (pin) {
    pyProbed = true;
    const pv = runAs(uvVenvCmd(pin.version), WS, 180000);
    if ((await pv.done).code === 0) { venv = DEFAULT_VENV; note(`used Python ${pin.version} from ${pin.from}`); }
  }
  const dv = venv ? null : runAs(DEFAULT_VENV_CMD, WS, 120000);
  if (dv && (await dv.done).code === 0) venv = DEFAULT_VENV;
  log("default venv:", venv || "none (python3 -m venv failed)");
  const adapted = (s) => { const a = adaptCommand(s.command); a.notes.forEach(note); return a.command; };
  for (const s of steps) {
    if (failed) break;
    const remaining = JOB_BUDGET_MS - (Date.now() - started);
    if (remaining < 5000) { result.error = "Job command budget (16 min) used up."; break; }
    const cwd = s.cwd === "." ? cur : `${WS}/${s.cwd}`;
    const limit = Math.min(stepLimitSeconds(s.command, s.timeout_seconds) * 1000, remaining);
    s.status = "running";
    await progress(seq++, { event: "step", index: s.index, status: "running" });
    const t0 = Date.now();
    log(`step ${s.index + 1}: ${s.command}`);
    if (s.kind === "materialize") {
      const r = await writeFileAs(s, cwd);
      s.duration_ms = Date.now() - t0;
      s.exit_code = r.code;
      s.status = r.code === 0 ? "passed" : "failed";
      s.log_tail = tail(r.out);
      if (s.status !== "passed") failed = true;
    } else if (s.kind === "server") {
      // P17 fix 5: a server that exits at once on a known runner mismatch (OpenSSL 3, .bin not executable, start
      // without a build) gets ONE retry with the fixed command, the same rules as a command step.
      let run, exited, urls, ready, readyAt, logPort, seen, base, retried = null;
      for (let attempt = 0; attempt < 2; attempt++) {
      const cmd = retried ? retried.command : adapted(s);
      base = stepBaseline(); // P19: what listened before this attempt never counts as its server
      run = runAs(inManifestDir(guardCd(cmd)), cwd, limit, { background: true, venv });
      exited = null;
      run.done.then((r) => { exited = r; });
      urls = loopbackVariants(s.ready_url);
      ready = null; readyAt = null; logPort = null;
      seen = {};
      while (!ready && exited === null && Date.now() < serverDeadline(t0, limit, readyAt, remaining)) {
        await sleep(1000);
        if (readyAt === null) {
          const sig = readySignal(stripMark(run.output()));
          if (sig.ready) {
            readyAt = Date.now(); logPort = sig.port;
            if (logPort && String(logPort) !== new URL(s.ready_url).port) urls = [...urls, ...portVariants(s.ready_url, logPort)];
            log(`  server log says ready${logPort ? ` on port ${logPort}` : ""}; probing up to ${READY_GRACE_MS / 1000} s more`);
          }
        }
        ready = await probe(urls, seen, ownedBy(base));
        if (!ready && Date.now() - t0 > 3000) { // P11: the log-line port first, then whatever the step really listens on
          const extra = (listeningPorts(base) ?? []).filter((p) => !urls.some((u) => new URL(u).port === String(p)));
          if (extra.length) { log(`  step is listening on port ${extra.join(", ")}`); urls = [...urls, ...extra.flatMap((p) => portVariants(s.ready_url, p))]; ready = await probe(urls, seen, ownedBy(base)); }
        }
      }
      if (ready || !exited || exited.code === 0 || retried || seen.error) break;
      const outText = stripMark(run.output());
      let hasDev = false;
      if (/Could not find a production build|next build|no such file or directory/i.test(outText)) {
        const pj = runAs("grep -cE '\"dev\"[[:space:]]*:' package.json", cwd, 10000);
        await pj.done;
        hasDev = /^[1-9]/.test(stripMark(pj.output()).trim());
      }
      retried = retriesLeft > 0 ? retryFor(cmd, outText, { hasDev }) : null;
      if (!retried || remaining - (Date.now() - t0) < 30000) { retried = null; break; }
      retriesLeft--;
      s.attempts = [attemptOf(cmd, exited.code, "failed", null)];
      killAll();
      await sleep(500);
      log(`  retry: ${retried.note}`);
      note(retried.note);
      }
      s.duration_ms = Date.now() - t0;
      if (ready) {
        s.status = "passed"; s.exit_code = null; s.ready_url_hit = ready.url; s.http_status = ready.status;
        log(`  server answered HTTP ${ready.status} at ${ready.url}`);
        await confirmServer(s, ready, run);
        result.final_screenshot = s.screenshot ?? null;
        if (staticServerCmd(retried ? retried.command : s.command) && unbuiltPage(ready.body)) s.probe_note = UNBUILT_NOTE;
      } else if (seen.error && !exited) {
        // The server was up and answered, but only with HTTP >= 500 until the deadline: report what it said.
        s.status = "failed"; s.exit_code = null; s.http_status = seen.error.status; s.ready_url_hit = seen.error.url;
        log(`  server answered HTTP ${seen.error.status} at ${seen.error.url} (never a page below 500)`);
        failed = true;
      } else {
        s.status = exited ? "failed" : "timed_out";
        s.exit_code = exited ? exited.code : null;
        failed = true;
        const pn = probeNote(seen);
        if (pn) s.probe_note = pn;
      }
      if (s.probe_note) log(`  ${s.probe_note}`);
      killAll();
      await sleep(500);
      const readyNote = readyAt === null ? "" : `[coldstart] the server log printed a ready line${logPort ? ` naming port ${logPort}` : ""}; probing ran up to ${READY_GRACE_MS / 1000} s more and ${ready ? "the page answered" : "no page answered"}\n`;
      const errNote = !ready && s.http_status ? `[coldstart] server answered HTTP ${s.http_status} at ${s.ready_url_hit}\n` : "";
      if (retried) { s.attempts.push(attemptOf(retried.command, s.exit_code, s.status, retried.note)); if (ready) s.fixed_by = retried.note; }
      const retryNote = retried ? `[coldstart] first try failed; ${retried.note}\n` : "";
      s.log_tail = retryNote + readyNote + errNote + tail(stripMark(run.output()));
    } else {
      const base = looksLikeRun(s.command) ? stepBaseline() : null; // P19: before the spawn, so the child is new
      const run = runAs(inManifestDir(guardCd(adapted(s))), cwd, limit, { venv });
      // P11: a command that starts an app is a server we did not know about: find its port and probe it.
      let hit = null, exited = null;
      run.done.then((r) => { exited = r; });
      if (looksLikeRun(s.command)) {
        const seen = {};
        while (!hit && exited === null && Date.now() < t0 + limit) {
          await sleep(1000);
          if (Date.now() - t0 < 3000) continue;
          const sig = readySignal(stripMark(run.output()));
          const ports = [...(sig.port ? [sig.port] : []), ...(listeningPorts(base) ?? []).filter((p) => p !== sig.port)];
          if (ports.length) hit = await probe(ports.flatMap((p) => portVariants("http://127.0.0.1/", p)), seen, ownedBy(base));
        }
        if (hit && staticServerCmd(s.command) && unbuiltPage(hit.body)) s.probe_note = UNBUILT_NOTE;
        else if (!hit && probeNote(seen)) s.probe_note = probeNote(seen);
      }
      if (hit) {
        s.kind = "server"; s.status = "passed"; s.exit_code = null; s.ready_url_hit = hit.url; s.http_status = hit.status;
        s.duration_ms = Date.now() - t0;
        log(`  command started a server: HTTP ${hit.status} at ${hit.url}`);
        await confirmServer(s, hit, run);
        result.final_screenshot = s.screenshot ?? null;
        killAll();
        await sleep(500);
        s.log_tail = `[coldstart] this command kept running and answered HTTP ${hit.status} at ${hit.url}\n` + tail(stripMark(run.output()));
        log(`  -> ${s.status} in ${s.duration_ms} ms`);
        save();
        await progress(seq++, { event: "step", index: s.index, status: s.status, exit_code: null, duration_ms: s.duration_ms, log_tail: tail(s.log_tail, 4096) });
        continue;
      }
      let r = exited ?? await run.done;
      killAll();
      let out = run.output();
      // P13: one retry for a known runner mismatch (npm peer conflict, pnpm 10 build block, Python 3.12 without distutils).
      let re = r.code !== 0 && !r.timedOut ? retryFor(adapted(s), stripMark(out)) : null;
      // P14 fix 1: no rule matched the step output: look at npm's debug log and the pinned package manager too.
      if (r.code !== 0 && !r.timedOut && !re) {
        const cmd = adapted(s), text = stripMark(out), ctx = {};
        if (/\bnpm\s+(?:install|i|ci)\b/.test(cmd)) {
          const nl = runAs(npmLogCmd((Date.now() - t0) / 60000 + 1), WS, 15000);
          await nl.done;
          ctx.npmLog = stripMark(nl.output()).trim().slice(0, 1200);
        }
        if (/(^|[\s;&|(])pnpm\s/.test(cmd) && /corepack/i.test(text)) {
          const pj = runAs("head -c 100000 package.json", carriedCwd(out, cwd), 10000);
          await pj.done;
          ctx.packageManager = packageManagerOf(stripMark(pj.output()));
        }
        if (ctx.npmLog || ctx.packageManager) re = retryFor(cmd, text, ctx);
      }
      // P14 fix 2: pinned packages without a build for our Python 3.12: probe 3.12 -> 3.9 with prebuilt wheels only,
      // retry ONCE in a fresh venv on the newest that resolves, pins unchanged; none resolves -> grey, package named.
      let pyNone = null;
      if (r.code !== 0 && !r.timedOut && !re && !pyProbed && PY_BUILD_FAIL.test(stripMark(out)) && pyRequirementsOf(adapted(s))) {
        pyProbed = true;
        const pr = runAs(pyProbeCmd(pyRequirementsOf(adapted(s))), carriedCwd(out, cwd), 150000);
        await pr.done;
        const got = parseProbe(stripMark(pr.output()));
        log(`  python probe: ${got ? (got.version ?? "none") : "could not run"}`);
        if (got?.version && got.version !== "3.12")
          re = { command: adapted(s), venvPython: got.version, fresh: true,
            note: `${got.pkg ? `${got.pkg} has` : "the pinned packages have"} no build for Python 3.12; we used ${got.version} (uv), pins unchanged` };
        else if (got?.none) pyNone = noPythonLine(got.pkg);
      }
      const left = limit - (Date.now() - t0);
      if (re && left > 30000 && retriesLeft > 0) {
        retriesLeft--;
        let ok = true;
        if (re.venvPython) ok = (await runAs(re.fresh ? freshVenvCmd(re.venvPython) : uvVenvCmd(re.venvPython), WS, 180000).done).code === 0;
        if (ok) {
          log(`  retry: ${re.note}`);
          const again = runAs(inManifestDir(guardCd(re.command)), cwd, left, { venv: re.venvPython ? DEFAULT_VENV : venv });
          const first = attemptOf(adapted(s), r.code, r.timedOut ? "timed_out" : "failed", null);
          r = await again.done;
          killAll();
          s.attempts = [first, attemptOf(re.command, r.timedOut ? null : r.code, r.timedOut ? "timed_out" : r.code === 0 ? "passed" : "failed", re.note)];
          if (r.code === 0 && !r.timedOut) s.fixed_by = re.note;
          out = `[coldstart] first try failed; ${re.note}\n` + again.output();
          note(re.note);
        }
      }
      if (pyNone) { out = `${out}\n${pyNone}\n`; note(pyNone.replace(/^\[coldstart\] /, "")); }
      s.duration_ms = Date.now() - t0;
      s.exit_code = r.timedOut ? null : r.code;
      s.status = r.timedOut ? "timed_out" : r.code === 0 ? "passed" : "failed";
      s.log_tail = tail(stripMark(out));
      cur = carriedCwd(out, cur);
      venv = carriedVenv(out);
      if (cur !== WS) s.ran_in = cur.replace(HOME, "~");
      if (s.status !== "passed") failed = true;
    }
    log(`  -> ${s.status} exit=${s.exit_code} in ${s.duration_ms} ms`);
    if (failed) s.suggestion = suggest(s, s.log_tail, steps.slice(0, s.index));
    save();
    await progress(seq++, { event: "step", index: s.index, status: s.status, exit_code: s.exit_code,
      duration_ms: s.duration_ms, log_tail: tail(s.log_tail, 4096) });
  }
  const allPassed = steps.every((s) => s.status === "passed");
  result.status = failed ? "failed" : allPassed ? "passed" : "incomplete";
  save();
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
