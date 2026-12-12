// P12 standard start: the README gives no run steps, so ColdStart tries the standard way from the project's own files.
// Order (first match wins, the repo root first, then one folder down, client/ and server/ style folders first):
//  1. package.json with a start, dev or serve script: install with the lockfile's manager, then run that script.
//  2. index.html with no package.json: serve the folder with Python's built-in static server.
//  3. requirements.txt or pyproject.toml: venv + install, then manage.py runserver, a streamlit / FastAPI / Flask
//     entry found from its imports, or app.py / main.py.
//  4. go.mod: go run .
//  5. Dockerfile alone: no steps (the runner has no container daemon), the run stays grey.
// Every step is marked inferred: true. These are never README steps, so a failure never blames the README.
// No repo-specific rule lives here: only file names and the standard commands of each toolchain.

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

function nodePlan(dir, pkgText, files) {
  let pkg;
  try { pkg = JSON.parse(pkgText); } catch { return null; }
  const scripts = pkg && typeof pkg.scripts === "object" && pkg.scripts ? pkg.scripts : {};
  const name = ["start", "dev", "serve"].find((k) => typeof scripts[k] === "string" && scripts[k].trim());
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
export async function detectStandard({ files, read }) {
  if (!files || !files.size) return null;
  const dirs = candidateDirs(files);
  for (const dir of dirs) {
    if (files.has(join(dir, "package.json"))) {
      const p = nodePlan(dir, (await read(join(dir, "package.json"))) ?? "", files);
      if (p) return p;
    } else if (files.has(join(dir, "index.html"))) return staticPlan(dir);
    const py = await pythonPlan(dir, files, read);
    if (py) return py;
    const go = await goPlan(dir, files, read);
    if (go) return go;
  }
  const docker = dirs.find((d) => files.has(join(d, "Dockerfile")));
  if (docker) return { from: join(docker, "Dockerfile"), steps: [], reason: "only a Dockerfile, and the runner has no container daemon" };
  return null;
}

/** The card's words for an inferred plan. */
export const inferredNote = (from) => `README gives no run steps; we tried the standard way from ${from}`;
