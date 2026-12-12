// P12 standard start: the README gives no run steps, so ColdStart tries the standard way from the project's own files.
// Order (first match wins, the repo root first, then one folder down, client/ and server/ style folders first):
//  1. package.json with a start, dev or serve script: install with the lockfile's manager, then run that script.
//  2. index.html with no package.json: serve the folder with Python's built-in static server.
//     P14: no index.html in those folders: look for .html pages up to 2 folders deep (never node_modules, dist,
//     dot folders); one page (or the one most linked from the others) is served only when every local file it
//     links (src/href) exists; a tie, a missing file or a dapp (truffle/hardhat config, web3/ethers/wallet code)
//     stays grey with the reason.
//  3. manage.py importing django (with or without a dependency list): runner/django.mjs, fixed allow-list, sqlite
//     settings only, migrate before runserver.
//     requirements.txt or pyproject.toml: venv + install, then a streamlit / FastAPI / Flask
//     entry found from its imports, or app.py / main.py.
//  4. go.mod: go run .
//  5. Dockerfile alone: no steps (the runner has no container daemon), the run stays grey.
// Every step is marked inferred: true. These are never README steps, so a failure never blames the README.
// No repo-specific rule lives here: only file names and the standard commands of each toolchain.

import { djangoPlan } from "./django.mjs";

const PREFERRED = ["client", "frontend", "web", "app", "server", "backend", "api", "src", "site", "public", "docs"];
const PY_NAMES = ["manage.py", "app.py", "main.py", "streamlit_app.py", "server.py", "run.py", "api.py", "application.py", "wsgi.py"];
const MAX_PY_READS = 6;

/** Candidate folders: the root, then each top-level folder (preferred names first, then A-Z). */
export function candidateDirs(files) {
  const top = new Set();
  for (const f of files) { const i = f.indexOf("/"); if (i > 0 && f.indexOf("/", i + 1) < 0) top.add(f.slice(0, i)); }
  const rank = (d) => { const i = PREFERRED.indexOf(d.toLowerCase()); return i < 0 ? PREFERRED.length : i; };
  return [".", ...[...top].filter((d) => !d.startsWith(".") && !/^(node_modules|vendor|dist|build|\.github)$/i.test(d))
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))];
}

const join = (dir, f) => (dir === "." ? f : `${dir}/${f}`);
const portIn = (text, re, dflt) => { const m = re.exec(String(text)); const p = m ? Number(m[1]) : dflt; return p > 0 && p < 65536 ? p : dflt; };
const step = (title, command, cwd, extra = {}) => ({ title, command, cwd, kind: "command", ready_url: null,
  timeout_seconds: 300, capture_screenshot: false, inferred: true, ...extra });
const server = (title, command, cwd, port) => step(title, command, cwd,
  { kind: "server", ready_url: `http://127.0.0.1:${port}/`, timeout_seconds: 240, capture_screenshot: true });

/** Port a node script will most likely use: an explicit --port/-p/PORT=, else the tool's default. */
export function nodePort(script) {
  const s = String(script);
  const explicit = /(?:--port[ =]|\s-p\s+|\bPORT=)(\d{2,5})\b/.exec(s);
  if (explicit) return Number(explicit[1]);
  if (/\bvite\b/.test(s)) return 5173;
  if (/\bng\s+serve\b/.test(s)) return 4200;
  if (/\bvue-cli-service\s+serve\b|\bwebpack(?:-dev-server|\s+serve)\b/.test(s)) return 8080;
  if (/\bastro\b/.test(s)) return 4321;
  if (/\b(?:http-server|live-server)\b/.test(s)) return 8080;
  if (/\bserve\b/.test(s) && !/\bnpm\b/.test(s)) return 3000;
  return 3000;
}

/** P17 fix 2: the script that starts the app from a fresh clone. "start" unless it serves a production build
 *  that nothing has made yet (next start, vite preview, serve -s build, node dist/...) and a "dev" script exists. */
const PROD_START = /\bnext\s+start\b|\bvite\s+preview\b|\bserve\s+(?:-s\s+)?(?:build|dist|out)\b|\bnode\s+(?:\.\/)?(?:dist|build)\/|\bnuxt\s+start\b|\bremix-serve\b|\bastro\s+preview\b/;
export function startScript(scripts = {}) {
  const ok = (k) => typeof scripts[k] === "string" && scripts[k].trim();
  if (ok("start") && ok("dev") && PROD_START.test(scripts.start)) return "dev";
  return ["start", "dev", "serve"].find(ok);
}

function nodePlan(dir, pkgText, files) {
  let pkg;
  try { pkg = JSON.parse(pkgText); } catch { return null; }
  const scripts = pkg && typeof pkg.scripts === "object" && pkg.scripts ? pkg.scripts : {};
  const name = startScript(scripts);
  if (!name) return null;
  const has = (f) => files.has(join(dir, f));
  const pm = has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : (has("bun.lockb") || has("bun.lock")) ? "bun" : "npm";
  const run = pm === "npm" ? `npm run ${name}` : `${pm} run ${name}`;
  const lock = { pnpm: "pnpm-lock.yaml", yarn: "yarn.lock", bun: has("bun.lock") ? "bun.lock" : "bun.lockb", npm: "package-lock.json" }[pm];
  return { from: join(dir, "package.json"), steps: [
    step(`Install dependencies with ${pm}${has(lock) ? ` (${lock})` : ""}`, `${pm} install`, dir),
    server(`Run the package.json "${name}" script`, run, dir, nodePort(scripts[name])),
  ] };
}

function staticPlan(dir) {
  return { from: join(dir, "index.html"), steps: [
    server("Serve the static site folder", "python3 -m http.server 8000 --bind 127.0.0.1", dir, 8000)] };
}

// ---- P14 fix 3: static pages without an index.html where we looked ----
const SKIP_DIR = /^(node_modules|dist|vendor|\.venv|venv|__pycache__)$/i;
const MAX_HTML = 12;
const CHAIN_CONFIG = /(^|\/)(truffle(-config)?\.(c?js|ts)|hardhat\.config\.(c?js|ts)|foundry\.toml)$/i;
const WALLET_CODE = /\bweb3(?:\.min)?\.js\b|\bnew\s+Web3\s*\(|\bethers(?:\.min)?\.js\b|\bethers\.(?:providers|BrowserProvider|JsonRpcProvider)\b|\bwindow\.ethereum\b|\bweb3modal\b|\b(?:localhost|127\.0\.0\.1):(?:7545|8545)\b/i;
const dirOf = (f) => (f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : ".");
const depthOk = (f) => { const parts = f.split("/"); return parts.length <= 3 && !parts.slice(0, -1).some((d) => d.startsWith(".") || SKIP_DIR.test(d)); };

/** Local files a page links with src= / href= (no URLs, anchors, mail, data, templates), as written. */
export function localRefs(html) {
  const out = new Set();
  for (const m of String(html).matchAll(/\b(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const r = (m[1] ?? m[2] ?? "").trim();
    if (!r || /^(?:[a-z][\w+.-]*:|\/\/|#|\{|\$|<)/i.test(r) || /[{}<>$]/.test(r)) continue;
    out.add(r);
  }
  return [...out];
}

/** Repo path a ref points to from `page`, or null when it leaves the repo. A leading "/" is the served root. */
export function resolveRef(page, ref, root) {
  const clean = decodeURIComponentSafe(ref.split(/[?#]/)[0]);
  if (!clean) return null;
  const base = clean.startsWith("/") ? (root === "." ? "" : root) : dirOf(page) === "." ? "" : dirOf(page);
  const parts = [];
  for (const seg of `${base}/${clean}`.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") { if (!parts.length) return null; parts.pop(); } else parts.push(seg);
  }
  return parts.join("/") + (clean.endsWith("/") ? "/" : "");
}
function decodeURIComponentSafe(s) { try { return decodeURIComponent(s); } catch { return s; } }

const commonDir = (paths) => {
  let parts = dirOf(paths[0]) === "." ? [] : dirOf(paths[0]).split("/");
  for (const p of paths.slice(1)) {
    const q = dirOf(p) === "." ? [] : dirOf(p).split("/");
    let i = 0; while (i < parts.length && i < q.length && parts[i] === q[i]) i++;
    parts = parts.slice(0, i);
  }
  return parts.length ? parts.join("/") : ".";
};

/**
 * A static page plan when no folder we looked at had index.html, or a grey { steps: [], reason } when pages
 * exist but serving one would overclaim (tie, missing local files, dapp). null when the repo has no pages.
 */
/** P18: an index.html that is a bundler's source entry (Vite/CRA/TS) is not the app until it is built: served as a
 *  static file it shows a blank page or raw %PUBLIC_URL%, so it is never a start. Returns the grey reason or null. */
const BUNDLER_CONFIG = /(^|\/)(vite|webpack|rollup|parcel|next|svelte|astro)\.config\.[cm]?[jt]s$|(^|\/)package\.json$/;
export function unbuiltSource(page, html, files) {
  const t = String(html ?? "");
  const entry = /<script[^>]*type=["']module["'][^>]*src=["'][^"']*(\.(?:tsx|jsx|ts)|\/src\/main\.[cm]?js)["']/i.test(t)
    || /%PUBLIC_URL%|%VITE_[A-Z_]+%/.test(t)
    || /<script[^>]*type=["']module["'][^>]*>[^<]*\bimport\s[^<]*from\s+["'](?![./]|https?:)[^"']+["']/i.test(t);
  if (!entry) return null;
  const dir = page.includes("/") ? page.slice(0, page.lastIndexOf("/") + 1) : "";
  const near = [...files].some((f) => BUNDLER_CONFIG.test(f) && (f.startsWith(dir) || dir.startsWith(f.replace(/[^/]*$/, ""))));
  return near ? `${page} is the source page of a bundled front end (it needs a build or dev server); serving it as a static file would show a blank page, so we did not` : null;
}

export async function staticSearch(files, read, named = null) {
  const pages = named ? [named] : [...files].filter((f) => /\.html?$/i.test(f) && depthOk(f)).sort();
  if (!pages.length) return null;
  const chain = [...files].find((f) => CHAIN_CONFIG.test(f) && !f.split("/").some((d) => SKIP_DIR.test(d)));
  if (chain) return { from: pages[0], steps: [], reason: `front-end needs a local chain + wallet (${chain}); we did not serve it` };
  if (pages.length > MAX_HTML) return { from: pages[0], steps: [], reason: `${pages.length} static pages and no index.html; we did not guess which one to open` };
  const text = new Map();
  for (const p of pages) text.set(p, (await read(p)) ?? "");
  // The page to open: an index.html (when exactly one), else the sole page, else the one most linked by the others.
  const idx = pages.filter((p) => /(^|\/)index\.html?$/i.test(p));
  let pick = idx.length === 1 ? idx[0] : null;
  if (!pick && idx.length > 1) return { from: idx[0], steps: [], reason: `several index pages (${idx.slice(0, 3).join(", ")}); we did not guess which one to open` };
  if (!pick && pages.length === 1) pick = pages[0];
  if (!pick) {
    const inbound = new Map(pages.map((p) => [p, 0]));
    for (const p of pages) for (const r of localRefs(text.get(p))) {
      const t = resolveRef(p, r, ".");
      if (t && t !== p && inbound.has(t)) inbound.set(t, inbound.get(t) + 1);
    }
    const ranked = [...inbound].sort((a, b) => b[1] - a[1]);
    if (ranked[0][1] === ranked[1][1])
      return { from: ranked[0][0], steps: [], reason: `several static pages tie (${ranked.filter((r) => r[1] === ranked[0][1]).slice(0, 3).map((r) => r[0]).join(", ")}); we did not guess which one to open` };
    pick = ranked[0][0];
  }
  const html = text.get(pick);
  const unbuilt = unbuiltSource(pick, html, files);
  if (unbuilt) return { from: pick, steps: [], reason: unbuilt };
  const refs = localRefs(html);
  const targets = refs.map((r) => resolveRef(pick, r, dirOf(pick)));
  const has = (t) => t != null && (t.endsWith("/") ? [...files].some((f) => f.startsWith(t)) : files.has(t) || files.has(`${t}/index.html`));
  const missing = refs.filter((_, i) => !has(targets[i]));
  if (missing.length)
    return { from: pick, steps: [], reason: `${pick} links ${missing.length} local file${missing.length > 1 ? "s" : ""} the repo does not have (${missing.slice(0, 3).join(", ")}); we did not serve it` };
  const scripts = targets.filter((t) => t && /\.m?js$/i.test(t)).slice(0, 4);
  let code = html;
  for (const t of scripts) code += "\n" + ((await read(t)) ?? "");
  if (WALLET_CODE.test(code)) return { from: pick, steps: [], reason: `front-end needs a local chain + wallet (web3/ethers code in ${pick}); we did not serve it` };
  const root = commonDir([pick, ...targets.filter((t) => t && !t.endsWith("/"))]);
  const rel = root === "." ? pick : pick.slice(root.length + 1);
  const s = server(`Serve the static pages and open ${rel}`, "python3 -m http.server 8000 --bind 127.0.0.1", root, 8000);
  s.ready_url = `http://127.0.0.1:8000/${rel.split("/").map(encodeURIComponent).join("/")}`;
  return { from: pick, steps: [s], note: `static pages, no server of its own; we served ${root === "." ? "the repo" : root} and opened ${rel} (all ${refs.length} local files it links exist)` };
}

/** What a Python file starts, from its imports; null when it is no web entry. */
export function pyEntry(file, text) {
  const t = String(text);
  const base = file.split("/").pop();
  if (base === "manage.py" && /\bdjango\b/i.test(t))
    return { command: "python manage.py runserver 127.0.0.1:8000", port: 8000, what: "Django manage.py runserver" };
  if (/^\s*(?:import\s+streamlit|from\s+streamlit\s+import)\b/m.test(t))
    return { command: `streamlit run ${base} --server.headless true --server.port 8501 --server.address 127.0.0.1`, port: 8501, what: "Streamlit app" };
  if (/^\s*from\s+fastapi\s+import\b|^\s*import\s+fastapi\b/m.test(t)) {
    const v = /^(\w+)\s*(?::\s*\w+\s*)?=\s*(?:fastapi\.)?FastAPI\(/m.exec(t);
    if (v && /^[A-Za-z_]\w*\.py$/.test(base))
      return { command: `uvicorn ${base.slice(0, -3)}:${v[1]} --host 127.0.0.1 --port 8000`, port: 8000, what: "FastAPI app" };
  }
  if (/^\s*from\s+flask\s+import\b|^\s*import\s+flask\b/m.test(t)) {
    if (/\.run\s*\(/.test(t)) return { command: `python ${base}`, port: portIn(t, /\bport\s*=\s*(\d{2,5})\b/, 5000), what: "Flask app" };
    return { command: `flask --app ${base} run --host 127.0.0.1 --port 5000`, port: 5000, what: "Flask app" };
  }
  if (/\.run\s*\(|\bserve_forever\s*\(|\bgradio\b|\bHTTPServer\b/.test(t))
    return { command: `python ${base}`, port: portIn(t, /\b(?:server_)?port\s*=\s*(\d{2,5})\b/, 8000), what: "Python app" };
  return null;
}

async function pythonPlan(dir, files, read) {
  const req = files.has(join(dir, "requirements.txt"));
  const proj = files.has(join(dir, "pyproject.toml"));
  // P14 A1 fix 4: Django goes through the fixed allow-list (runner/django.mjs), with or without a dependency list.
  const manage = files.has(join(dir, "manage.py")) ? await read(join(dir, "manage.py")) : null;
  if (manage != null && pyEntry("manage.py", manage.slice(0, 20000)))
    return djangoPlan(dir, files, read, req ? "requirements.txt" : proj ? "pyproject.toml" : null, step, server);
  if (!req && !proj) return null;
  const here = [...files].filter((f) => f.endsWith(".py") && (dir === "." ? !f.includes("/") : f.startsWith(`${dir}/`) && !f.slice(dir.length + 1).includes("/")));
  const names = here.map((f) => f.split("/").pop());
  const order = [...PY_NAMES.filter((n) => names.includes(n)), ...names.filter((n) => !PY_NAMES.includes(n)).sort()].slice(0, MAX_PY_READS);
  let entry = null;
  for (const n of order) {
    const text = await read(join(dir, n));
    if (text == null) continue;
    entry = pyEntry(n, text.slice(0, 20000));
    if (entry) break;
  }
  if (!entry) return null;
  const install = req ? "pip install -r requirements.txt" : "pip install .";
  const manifest = req ? "requirements.txt" : "pyproject.toml";
  return { from: join(dir, manifest), steps: [
    step(`Create a Python venv and install ${manifest}`, `python3 -m venv .venv\nsource .venv/bin/activate\n${install}`, dir),
    server(`Run the ${entry.what}`, entry.command, dir, entry.port),
  ] };
}

async function goPlan(dir, files, read) {
  if (!files.has(join(dir, "go.mod")) || !files.has(join(dir, "main.go"))) return null;
  const main = (await read(join(dir, "main.go"))) ?? "";
  if (!/^package\s+main\b/m.test(main)) return null;
  return { from: join(dir, "go.mod"), steps: [server("Run the Go program", "go run .", dir, portIn(main, /"(?:[\w.]*)?:(\d{2,5})"/, 8080))] };
}

/**
 * The standard-files plan, or null when nothing fits. `files` is the Set of blob paths at this commit,
 * `read(path)` returns the file text (or null). A Dockerfile alone returns { from, steps: [], reason }.
 */
export async function detectStandard({ files, read, readme = "" }) {
  if (!files || !files.size) return null;
  // P17 fix 0a: the README names the page to open ("run frontend/HomePage/index.html"): that page is the start.
  const named = readmePage(readme, files);
  if (named) {
    const p = await staticSearch(files, read, named);
    return { ...p, readme_page: named, ...(p.note ? { note: p.note.replace(/^static pages, no server of its own/, `README names the page ${named}, no server of its own`) } : {}) };
  }
  const dirs = candidateDirs(files);
  for (const dir of dirs) {
    if (files.has(join(dir, "package.json"))) {
      const p = nodePlan(dir, (await read(join(dir, "package.json"))) ?? "", files);
      if (p) return p;
    } else if (files.has(join(dir, "index.html"))) {
      const chain = [...files].find((f) => CHAIN_CONFIG.test(f) && !f.split("/").some((d) => SKIP_DIR.test(d)));
      if (chain) return { from: join(dir, "index.html"), steps: [], reason: `front-end needs a local chain + wallet (${chain}); we did not serve it` };
      if (WALLET_CODE.test((await read(join(dir, "index.html"))) ?? ""))
        return { from: join(dir, "index.html"), steps: [], reason: `front-end needs a local chain + wallet (web3/ethers code in ${join(dir, "index.html")}); we did not serve it` };
      const unbuilt = unbuiltSource(join(dir, "index.html"), await read(join(dir, "index.html")), files);
      if (unbuilt) return { from: join(dir, "index.html"), steps: [], reason: unbuilt };
      return staticPlan(dir);
    }
    const py = await pythonPlan(dir, files, read);
    if (py) return py;
    const go = await goPlan(dir, files, read);
    if (go) return go;
  }
  const page = await staticSearch(files, read);
  if (page) return page;
  const docker = dirs.find((d) => files.has(join(d, "Dockerfile")));
  if (docker) return { from: join(docker, "Dockerfile"), steps: [], reason: "only a Dockerfile, and the runner has no container daemon" };
  return null;
}

/** A page the README says to run or open ("run frontend/HomePage/index.html"), when the repo has it; else null. */
export function readmePage(readme, files) {
  for (const m of String(readme ?? "").matchAll(/\b(?:run|open|launch|start|double[- ]click)\b[^\n`]{0,30}?`?(\.?\/?[\w.\/-]+\.html?)\b/gi)) {
    const path = m[1].replace(/^\.?\//, "");
    if (files?.has(path)) return path;
  }
  return null;
}

/** The card's words for an inferred plan. */
export const inferredNote = (from) => `README gives no run steps; we tried the standard way from ${from}`;
