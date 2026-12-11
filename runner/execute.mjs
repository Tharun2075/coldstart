// Job 2 (UNTRUSTED target code, no secrets): clone the exact SHA as the
// unprivileged `coldstart` user and run each planned step with a cleared
// environment. This process (runner user) keeps the logs and result file;
// target processes cannot read them or this process's environment.
import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { LOG_TAIL, log, progress, readJson, tail } from "./lib.mjs";

const [planPath, resultPath] = process.argv.slice(2);
const plan = readJson(planPath, {});
const HOME = "/home/coldstart";
const WS = `${HOME}/ws`;
const JOB_BUDGET_MS = 8 * 60 * 1000;
const started = Date.now();
const SAFE_ENV = [
  "HOME=" + HOME, "USER=coldstart", "LOGNAME=coldstart", "SHELL=/bin/bash", "LANG=C.UTF-8",
  "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "CI=true", "TERM=dumb",
  "npm_config_update_notifier=false", "NO_UPDATE_NOTIFIER=1",
];

/** Run a shell command as `coldstart` with a cleared environment; returns {code, out, timedOut}. */
function runAs(cmd, cwd, timeoutMs, { background = false } = {}) {
  const child = spawn("sudo", ["-n", "-u", "coldstart", "-H", "/usr/bin/env", "-i", ...SAFE_ENV,
    `CS_CWD=${cwd}`, `CS_CMD=${cmd}`, "/bin/bash", "-c", 'cd "$CS_CWD" && eval "$CS_CMD"'],
    { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  const add = (d) => { out = tail(out + d.toString("utf8"), LOG_TAIL * 2); };
  child.stdout.on("data", add);
  child.stderr.on("data", add);
  const done = new Promise((resolve) => {
    let timedOut = false;
    const t = background ? null : setTimeout(() => { timedOut = true; killAll(); }, timeoutMs);
    child.on("close", (code, signal) => { if (t) clearTimeout(t); resolve({ code: code ?? (signal ? 137 : 1), timedOut }); });
  });
  return { child, done, output: () => out };
}

function killAll() {
  spawnSync("sudo", ["-n", "pkill", "-KILL", "-u", "coldstart"]);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loopbackVariants(url) {
  const u = new URL(url);
  const hosts = ["127.0.0.1", "localhost", "[::1]"];
  return [url, ...hosts.filter((h) => h !== u.hostname).map((h) => `${u.protocol}//${h}:${u.port}${u.pathname}`)];
}

async function probe(urls) {
  for (const u of urls) {
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(3000), redirect: "manual" });
      if (r.status < 500) return u;
    } catch { /* not up yet */ }
  }
  return null;
}

async function screenshot(url) {
  try {
    const require = createRequire(new URL("./", import.meta.url));
    const { chromium } = require("playwright-core");
    let browser;
    try { browser = await chromium.launch({ channel: "chrome", headless: true }); }
    catch { browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", headless: true }); }
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(url, { waitUntil: "load", timeout: 20000 }).catch(() => {});
    await sleep(1500);
    let buf = await page.screenshot({ type: "jpeg", quality: 60 });
    if (buf.length > 150 * 1024) {
      await page.setViewportSize({ width: 960, height: 600 });
      buf = await page.screenshot({ type: "jpeg", quality: 35 });
    }
    await browser.close();
    return buf.length <= 300 * 1024 ? `data:image/jpeg;base64,${buf.toString("base64")}` : null;
  } catch (e) {
    log("screenshot failed:", e.message);
    return null;
  }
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

  // Clone exactly the extracted SHA, as the target user.
  const clone = runAs(
    `mkdir -p ${WS} && cd ${WS} && git init -q && git remote add origin https://github.com/${plan.owner}/${plan.name}.git && git -c protocol.file.allow=never fetch -q --depth 1 --no-recurse-submodules origin ${plan.sha} && git checkout -q FETCH_HEAD && git rev-parse HEAD`, HOME, 120000);
  const cr = await clone.done;
  const head = clone.output().trim().split("\n").pop();
  if (cr.code !== 0 || head !== plan.sha) {
    result.status = "incomplete";
    result.error = `Clone of ${plan.sha} failed: ${tail(clone.output(), 2000)}`;
    save(); return;
  }

  let failed = false;
  for (const s of steps) {
    if (failed) break;
    const remaining = JOB_BUDGET_MS - (Date.now() - started);
    if (remaining < 5000) { result.error = "Job command budget (8 min) used up."; break; }
    const cwd = s.cwd === "." ? WS : `${WS}/${s.cwd}`;
    const limit = Math.min(s.timeout_seconds * 1000, remaining);
    s.status = "running";
    await progress(seq++, { event: "step", index: s.index, status: "running" });
    const t0 = Date.now();
    log(`step ${s.index + 1}: ${s.command}`);
    if (s.kind === "server") {
      const run = runAs(s.command, cwd, limit, { background: true });
      let exited = null;
      run.done.then((r) => { exited = r; });
      const urls = loopbackVariants(s.ready_url);
      let ready = null;
      while (!ready && exited === null && Date.now() - t0 < limit) {
        await sleep(1000);
        ready = await probe(urls);
      }
      s.duration_ms = Date.now() - t0;
      if (ready) {
        s.status = "passed"; s.exit_code = null; s.ready_url_hit = ready;
        await sleep(1500);
        s.screenshot = await screenshot(ready);
        if (!s.screenshot) s.screenshot_unavailable = true;
        result.final_screenshot = s.screenshot ?? null;
      } else {
        s.status = exited ? "failed" : "timed_out";
        s.exit_code = exited ? exited.code : null;
        failed = true;
      }
      killAll();
      await sleep(500);
      s.log_tail = tail(run.output());
    } else {
      const run = runAs(s.command, cwd, limit);
      const r = await run.done;
      killAll();
      s.duration_ms = Date.now() - t0;
      s.exit_code = r.timedOut ? null : r.code;
      s.status = r.timedOut ? "timed_out" : r.code === 0 ? "passed" : "failed";
      s.log_tail = tail(run.output());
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

await main();
