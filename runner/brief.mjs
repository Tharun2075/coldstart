// P14 judge brief: facts only, each with the repo file (or "run log") it comes from. No model writes any of it.
// extract.mjs calls repoFacts() (trusted job, git tree + a few raw file reads, no repo code runs);
// publish.mjs calls buildBrief() to join those facts with what the run did. A fact with no source is left out.
import { ENV_EXAMPLES } from "./services.mjs";

const SKIP_DIR = /(^|\/)(node_modules|\.git|vendor|dist|build|\.next|\.venv|venv|__pycache__|target|Pods|\.dart_tool)\//;
const SRC_EXT = /\.(m?[jt]sx?|cjs|py|go|rs|java|kt|kts|swift|dart|rb|php|cs|cpp|cc|c|h|hpp|sol|vue|svelte|html|css|scss)$/i;
const TEST_RE = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$|_test\.(go|py)$|Tests?\.(java|kt|swift)$/;
const DB_NAMES = [
  ["PostgreSQL", /\bpostgres(?:ql)?\b|\bpg\b|psycopg|asyncpg|POSTGRES_/i],
  ["MySQL", /\bmysql2?\b|mysqlclient|pymysql|\bmariadb\b|MYSQL_/i],
  ["MongoDB", /\bmongo(?:db|ose)?\b|pymongo|motor\b|MONGO(?:DB)?_?URI|MONGO_URL/i],
  ["Redis", /\bi?o?redis\b|REDIS_URL/i],
];
const CHAIN_FILES = /(^|\/)(truffle(-config)?\.js|hardhat\.config\.[jt]s|foundry\.toml)$/;
const CHAIN_DEPS = ["web3", "ethers", "wagmi", "viem", "@metamask/sdk", "truffle", "hardhat", "@truffle/contract"];
const PHONE_FILES = [[/(^|\/)AndroidManifest\.xml$/, "Android app"], [/(^|\/)pubspec\.yaml$/, "Flutter app"], [/\.xcodeproj\//, "iOS app"]];
const PHONE_DEPS = [["react-native", "React Native app"], ["expo", "Expo app"]];
const COMPOSE = /^(docker-)?compose\.ya?ml$/;
const CMD_START = /^(?:\$\s*)?(npm|npx|yarn|pnpm|bun|pip3?|python3?|uv|poetry|docker|docker-compose|go|cargo|flutter|make|mvn|gradle|\.\/gradlew|php|composer|bundle|rails|deno|streamlit|uvicorn|flask)\b/;

const depth = (p) => p.split("/").length;
const byDepth = (a, b) => depth(a) - depth(b) || a.localeCompare(b);
const fact = (text, source) => (text && source ? { text: String(text).slice(0, 300), source: String(source).slice(0, 200) } : null);
const pkgDeps = (j) => ({ ...(j?.dependencies ?? {}), ...(j?.devDependencies ?? {}) });
const json = (t) => { try { return JSON.parse(t); } catch { return null; } };

/** Key names from an .env example text: names only, never a value. */
export function envNames(text) {
  const out = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]{0,63})\s*=/.exec(line);
    if (m && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

/** First README lines inside fenced code blocks that start with a known tool, with their 1-based line numbers. */
export function readmeCommands(readme, max = 3) {
  const out = [];
  let fence = false;
  const lines = String(readme ?? "").split(/\r?\n/);
  for (let i = 0; i < lines.length && out.length < max; i++) {
    const l = lines[i].trim();
    if (/^(```|~~~)/.test(l)) { fence = !fence; continue; }
    if (!fence || !CMD_START.test(l) || l.length > 200) continue;
    const cmd = l.replace(/^\$\s*/, "");
    if (!out.some((o) => o.cmd === cmd)) out.push({ cmd, n: i + 1 });
  }
  return out;
}

/**
 * Facts from the repository's own files at the commit.
 * files: Set of blob paths; sizes: Map path -> bytes (may be empty); read(path) -> text | null;
 * readme / readmePath: the README text and its file name. Returns { needs, code, run } arrays of {text, source}.
 */
export async function repoFacts({ files, sizes = new Map(), read, readme = "", readmePath = "README.md", sha = "" }) {
  const all = [...(files ?? [])].filter((p) => !SKIP_DIR.test(`${p}`) && !SKIP_DIR.test(`/${p}`));
  const has = (re) => all.filter((p) => re.test(p)).sort(byDepth);
  const cache = new Map();
  const get = async (p) => { if (!cache.has(p)) cache.set(p, await Promise.resolve().then(() => read(p)).catch(() => null)); return cache.get(p); };
  const tree = `git tree at ${sha ? sha.slice(0, 7) : "this commit"}`;
  const needs = [], code = [], run = [];

  // Manifests read (shallowest first, a few only).
  const pkgPaths = has(/(^|\/)package\.json$/).slice(0, 3);
  const pkgs = [];
  for (const p of pkgPaths) { const j = json(await get(p)); if (j) pkgs.push([p, j]); }
  const pyReq = has(/(^|\/)requirements\.txt$/)[0];
  const reqText = pyReq ? await get(pyReq) : null;
  const pyproject = has(/(^|\/)pyproject\.toml$/)[0];
  const pyText = pyproject ? await get(pyproject) : null;
  const compose = has(/(^|\/)(docker-)?compose\.ya?ml$/)[0];
  const composeText = compose ? await get(compose) : null;
  const dockerfile = has(/(^|\/)Dockerfile$/)[0];
  const dockerText = dockerfile ? await get(dockerfile) : null;
  const settings = has(/(^|\/)settings\.py$/)[0];
  const settingsText = settings ? await get(settings) : null;
  const prisma = has(/(^|\/)schema\.prisma$/)[0];
  const prismaText = prisma ? await get(prisma) : null;
  const envFiles = [...new Set([...ENV_EXAMPLES.filter((f) => all.includes(f)), ...has(/(^|\/)\.env\.(example|sample|template|dist)$/)])].slice(0, 4);

  // ---- Needs ----
  const dbSeen = new Set();
  const dbFrom = (text, source, pick = (re) => re.test(text)) => {
    if (!text) return;
    for (const [name, re] of DB_NAMES) if (!dbSeen.has(name) && pick(re)) { dbSeen.add(name); needs.push(fact(`database: ${name}`, source)); }
  };
  if (composeText) dbFrom(composeText, compose, (re) => composeText.split(/\r?\n/).some((l) => /^\s*image\s*:/.test(l) && re.test(l)));
  for (const [p, j] of pkgs) dbFrom(Object.keys(pkgDeps(j)).join(" "), p);
  if (reqText) dbFrom(reqText, pyReq);
  if (pyText) dbFrom(pyText, pyproject);
  if (settingsText) {
    const eng = /ENGINE['"]?\s*[:=]\s*['"]django\.db\.backends\.(\w+)/.exec(settingsText);
    if (eng && eng[1] !== "sqlite3") dbFrom(eng[1], settings);
  }
  if (prismaText) { const pv = /provider\s*=\s*"(\w+)"/.exec(prismaText.split("datasource")[1] ?? ""); if (pv && pv[1] !== "sqlite") dbFrom(pv[1], prisma); }
  for (const f of envFiles) {
    const names = envNames(await get(f));
    dbFrom(names.join(" "), f);
    if (names.length) needs.push(fact(`keys named in ${f} (names only): ${names.slice(0, 12).join(", ")}${names.length > 12 ? ` and ${names.length - 12} more` : ""}`, f));
  }
  const chainFile = has(CHAIN_FILES)[0];
  const chainPkg = pkgs.find(([, j]) => CHAIN_DEPS.some((d) => d in pkgDeps(j)));
  if (chainFile) needs.push(fact("a local blockchain node and a browser wallet (smart-contract project)", chainFile));
  else if (chainPkg) needs.push(fact(`a blockchain node and a browser wallet (uses ${CHAIN_DEPS.filter((d) => d in pkgDeps(chainPkg[1])).join(", ")})`, chainPkg[0]));
  const phone = PHONE_FILES.map(([re, what]) => [has(re)[0], what]).find(([p]) => p)
    ?? pkgs.map(([p, j]) => [PHONE_DEPS.find(([d]) => d in pkgDeps(j)), p]).filter(([d]) => d).map(([d, p]) => [p, d[1]])[0];
  if (phone) needs.push(fact(`a phone or emulator (${phone[1]})`, phone[0]));
  if (compose) needs.push(fact("Docker with Compose", compose));
  else if (dockerfile) needs.push(fact("Docker (a Dockerfile is the container recipe)", dockerfile));

  // ---- Code facts ----
  for (const [p, j] of pkgs.slice(0, 2)) {
    const fw = ["next", "react", "vue", "svelte", "@angular/core", "express", "vite", "nuxt", "@nestjs/core", "electron", "react-native", "expo"].filter((d) => d in pkgDeps(j));
    code.push(fact(`stack: Node.js${fw.length ? ` (${fw.join(", ")})` : ""}`, p));
  }
  if (pyReq || pyproject) {
    const t = `${reqText ?? ""}\n${pyText ?? ""}`;
    const fw = ["django", "flask", "fastapi", "streamlit", "gradio", "torch", "tensorflow"].filter((d) => new RegExp(`(^|[\\s"'])${d}\\b`, "im").test(t));
    code.push(fact(`stack: Python${fw.length ? ` (${fw.join(", ")})` : ""}`, pyReq ?? pyproject));
  }
  for (const [re, name] of [[/(^|\/)go\.mod$/, "Go"], [/(^|\/)Cargo\.toml$/, "Rust"], [/(^|\/)pom\.xml$/, "Java (Maven)"], [/(^|\/)build\.gradle(\.kts)?$/, "Java/Kotlin (Gradle)"],
    [/(^|\/)pubspec\.yaml$/, "Dart/Flutter"], [/(^|\/)Gemfile$/, "Ruby"], [/(^|\/)composer\.json$/, "PHP"], [/\.sol$/, "Solidity"]]) {
    const p = has(re)[0];
    if (p) code.push(fact(`stack: ${name}`, p));
  }
  if (!code.length && all.includes("index.html")) code.push(fact("stack: static HTML page", "index.html"));
  const src = all.filter((p) => SRC_EXT.test(p));
  if (all.length) {
    const bytes = src.reduce((a, p) => a + (Number(sizes.get(p)) || 0), 0);
    code.push(fact(`size: ${all.length} files, ${src.length} source files${bytes ? ` (${Math.round(bytes / 1024)} KB of source)` : ""}`, tree));
    const tests = all.filter((p) => TEST_RE.test(p)).sort(byDepth);
    code.push(fact(tests.length ? `tests: ${tests.length} test file${tests.length === 1 ? "" : "s"} (e.g. ${tests[0]})` : "tests: no test files found", tree));
  }

  // ---- To run it yourself (README lines first, then derived from project files) ----
  for (const c of readmeCommands(readme, 3)) run.push(fact(c.cmd, `${readmePath} line ${c.n}`));
  const add = (text, source) => { if (run.length < 3 && !run.some((r) => r.text === text)) run.push(fact(text, source)); };
  if (compose) add("docker compose up", compose);
  for (const [p, j] of pkgs.slice(0, 1)) {
    const dir = p.includes("/") ? `cd ${p.slice(0, p.lastIndexOf("/"))} && ` : "";
    const s = j.scripts ?? {};
    const pick = ["dev", "start", "serve"].find((k) => typeof s[k] === "string");
    add(`${dir}npm install`, p);
    if (pick) add(`${dir}npm run ${pick}`, `${p} (scripts.${pick}: ${String(s[pick]).slice(0, 80)})`);
  }
  if (pyReq) add(`pip install -r ${pyReq}`, pyReq);
  if (all.includes("manage.py")) add("python manage.py runserver", "manage.py");
  if (dockerText) {
    const cmd = dockerText.split(/\r?\n/).filter((l) => /^\s*(CMD|ENTRYPOINT)\b/i.test(l)).pop();
    if (cmd) add(`docker build -t app . && docker run app   # image runs: ${cmd.trim().slice(0, 120)}`, dockerfile);
  }
  return { needs: needs.filter(Boolean).slice(0, 8), code: code.filter(Boolean).slice(0, 8), run: run.filter(Boolean).slice(0, 3) };
}

/** Fixed error classes read from a failed step's log tail (first match wins). */
const ERROR_CLASSES = [
  ["timed out", (s) => s.status === "timed_out"],
  // P17 fix 6: the specific causes the fresh-30 logs showed come before the broad classes that misread them.
  ["the runner could not reach Docker (permission denied on the Docker socket); a runner limit, not the repo", (_, l) => /permission denied[^\n]*docker|docker\.sock|Cannot connect to the Docker daemon/i.test(l)],
  ["a tool in node_modules/.bin could not run (permission denied, not missing)", (_, l) => /(?:^|\n)\s*(?:sh|bash): (?:\d+: )?[\w./@-]+: Permission denied/i.test(l)],
  ["npm ci failed (package-lock.json missing or out of sync with package.json)", (_, l) => /npm (?:error|ERR!)[^\n]*(?:help ci|npm ci|in sync|package-lock\.json)|`npm ci` can only install/i.test(l)],
  ["a tool is not installed (command not found)", (s, l) => s.exit_code === 127 || /command not found|not recognized as an internal/i.test(l)],
  ["database connection refused", (_, l) => /ECONNREFUSED.*(5432|3306|27017|6379)|could not connect to server|MongoNetworkError|MongooseServerSelectionError|Can't connect to MySQL/i.test(l)],
  ["a key or setting is missing", (_, l) => /KeyError: '[A-Z_]+'|environment variable|api[_ ]?key|is not set|missing.*(?:env|key|secret)/i.test(l)],
  ["a dependency is missing", (_, l) => /ModuleNotFoundError|Cannot find module|No module named|ERR_MODULE_NOT_FOUND|cannot find package/i.test(l)],
  ["install failed", (_, l) => /npm ERR!|ERESOLVE|pip.*error|Could not find a version|No matching distribution|failed building wheel/i.test(l)],
  ["build or compile error", (_, l) => /error TS\d+|SyntaxError|compilation failed|Build failed|error\[E\d+\]/i.test(l)],
  ["port already in use", (_, l) => /EADDRINUSE|address already in use/i.test(l)],
  ["network or download error", (_, l) => /ENOTFOUND|ETIMEDOUT|EAI_AGAIN|Could not resolve host/i.test(l)],
  ["permission denied", (_, l) => /EACCES|permission denied/i.test(l)],
];

export function errorClass(step) {
  if (!step) return null;
  const l = String(step.log_tail ?? step.log ?? "");
  const hit = ERROR_CLASSES.find(([, t]) => t(step, l));
  return hit ? hit[0] : null;
}

/** What the run did, from the run log only. */
export function triedFacts(plan, steps, status) {
  const out = [];
  const startNote = (Array.isArray(plan?.runner_notes) ? plan.runner_notes : []).find((n) => /never starts the app|dropped the README's start line/.test(String(n)));
  if (startNote) out.push(fact(String(startNote), "run log"));
  if (plan?.inferred?.from) out.push(fact(`no README run steps; tried the standard start from ${plan.inferred.from}`, plan.inferred.from));
  if (!steps.length) {
    if (status === "no_quickstart" || plan?.checks?.quickstart === false) out.push(fact("nothing was run: no runnable quickstart found", "run log"));
    return out.filter(Boolean);
  }
  const ran = steps.filter((s) => s.status && s.status !== "not_run");
  out.push(fact(`ran ${ran.length} of ${steps.length} planned steps`, "run log"));
  const last = ran[ran.length - 1];
  if (last) out.push(fact(`last step reached: ${last.index + 1}. ${String(last.command ?? "").split("\n").pop().slice(0, 160)} -> ${last.status}${Number.isInteger(last.exit_code) ? ` (exit ${last.exit_code})` : ""}`, "run log"));
  const bad = steps.find((s) => s.status === "failed" || s.status === "timed_out");
  const cls = errorClass(bad);
  if (cls) out.push(fact(`blocking error: ${cls}`, "run log"));
  return out.filter(Boolean);
}

const OK_STATES = ["all_in_window", "outside_window", "no_commits"];
/** Joins the extract facts with the run: { needs, tried, code, run }, each a list of {text, source}. */
export function buildBrief(plan, result, steps, status) {
  const rf = plan?.brief_facts && typeof plan.brief_facts === "object" ? plan.brief_facts : {};
  const list = (a, n) => (Array.isArray(a) ? a : []).filter((x) => x && typeof x.text === "string" && typeof x.source === "string").slice(0, n).map((x) => fact(x.text, x.source));
  const code = list(rf.code, 8);
  const loc = result?.code_loc;
  if (Number.isInteger(loc) && loc > 0 && loc < 1e8) code.push(fact(`lines of source: ${loc}`, `checkout at ${String(plan?.sha ?? "").slice(0, 7) || "this commit"} (git ls-files)`));
  const k = plan?.checks?.commits;
  if (k && OK_STATES.includes(k.state)) code.push(fact(k.state === "no_commits" ? "commits in the event window: none found" : `commits in the event window: ${k.inside} of ${k.total}`, "git history (default branch)"));
  const lic = plan?.checks?.license;
  if (lic && typeof lic.found === "boolean") code.push(fact(lic.found ? `licence file: ${lic.file}` : "licence file: none at the root", lic.found && lic.file ? lic.file : "git tree"));
  return { needs: list(rf.needs, 8), tried: triedFacts(plan, Array.isArray(steps) ? steps : [], status), code: code.filter(Boolean).slice(0, 10), run: list(rf.run, 3) };
}
