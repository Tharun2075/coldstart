import { posix } from "node:path";
// P13: fixed rules (no model) that adapt a README's commands to the runner, and say so on the card.
// Every rule returns notes in plain words; the card lists them as "what ColdStart changed".

const SETUP = "ColdStart setup (not from the README): ";
const setupStep = (title, command, cwd) => ({ title: SETUP + title, command, cwd, kind: "command", ready_url: null, timeout_seconds: 600, capture_screenshot: false, setup: true });

/** Tools the runner already has: `sudo apt install` of only these is skipped (the runner user has no sudo). */
const HAVE = new Set(["nodejs", "npm", "node", "python3", "python3-pip", "python3-venv", "python-is-python3", "pip", "git", "curl", "wget", "make", "build-essential", "unzip"]);
const SUDO_TOOL = /(^|&&\s*|;\s*)sudo\s+(?:-\S+\s+)*(?=(?:npm|npx|pip3?|yarn|pnpm|python3?|node|corepack)\b)/g;

/** One README command line -> {command, notes}. Drops sudo before npm/pip, skips apt installs of tools we have
 *  and nvm lines (the runner's Node is used). A step whose lines are all skipped becomes `true`. */
export function adaptCommand(cmd) {
  const notes = [], out = [];
  for (const raw of String(cmd ?? "").split("\n")) {
    let line = raw;
    const t = line.trim();
    const apt = /^sudo\s+apt(?:-get)?\s+(?:install\s+(?:-y\s+)?((?:[\w.+-]+\s*)+?)(?:\s+-y)?|update(?:\s+-y)?)\s*$/.exec(t);
    if (apt && (!apt[1] || apt[1].trim().split(/\s+/).every((p) => HAVE.has(p)))) { notes.push(`skipped '${t.slice(0, 60)}': the runner already has it`); continue; }
    if (/^nvm\s+(?:install|use)\b/.test(t)) { notes.push(`used the runner's Node instead of '${t.slice(0, 60)}'`); continue; }
    const win = windowsLine(line);
    if (win !== line) { notes.push(`rewrote the Windows command '${t.slice(0, 60)}' for Linux`); line = win; }
    if (SUDO_TOOL.test(line)) { SUDO_TOOL.lastIndex = 0; line = line.replace(SUDO_TOOL, "$1"); notes.push(`dropped 'sudo' from '${t.slice(0, 60)}'`); }
    SUDO_TOOL.lastIndex = 0;
    out.push(line);
  }
  const command = out.join("\n").trim() || "true";
  return { command: notes.length ? command : String(cmd ?? ""), notes };
}

/** P17 fix 4: one Windows README line -> its Linux form (py launcher, venv activate, copy, backslash paths).
 *  Other lines come back unchanged. */
export function windowsLine(line) {
  let l = String(line ?? "");
  const lead = /^\s*/.exec(l)[0];
  let t = l.slice(lead.length);
  const act = /^(?:\.\\|\.\/)?(?:source\s+|\.\s+)?((?:\.\\|\.\/)?[\w.-]+)[\\/]Scripts[\\/](?:activate(?:\.bat|\.ps1)?|Activate\.ps1)\s*$/i.exec(t)
    ?? /^(?:source\s+|\.\s+)?((?:\.\\|\.\/)?[\w.-]+)[\\/]Scripts[\\/](?:activate(?:\.bat|\.ps1)?|Activate\.ps1)\s*$/i.exec(t);
  if (act) return `${lead}. ${act[1].replace(/^\.[\\/]/, "")}/bin/activate`;
  let changed = false;
  t = t.replace(/^py(?:\s+-3(?:\.\d+)?)?(?=\s)/, () => { changed = true; return "python3"; });
  const cp = /^copy\s+(\S+)\s+(\S+)\s*$/i.exec(t);
  if (cp) { t = `cp ${cp[1]} ${cp[2]}`; changed = true; }
  if (changed || /^(?:python3?|cp|cd|node|pip3?)\s/.test(t)) {
    const slashed = t.replace(/(\S)\\(?=[\w.-])/g, "$1/").replace(/(^|\s)\.\\(?=[\w.-])/g, "$1./");
    if (slashed !== t) { t = slashed; changed = true; }
  }
  return changed ? lead + t : l;
}

/** Exact pnpm version a package.json "packageManager" field pins ("pnpm@8.15.4+sha512..." -> "8.15.4"), else null. */
export function pinnedPnpm(packageManager) {
  const m = /^pnpm@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)(?:\+\S*)?$/.exec(String(packageManager ?? "").trim());
  return m ? m[1] : null;
}

/** corepack itself failed while fetching or verifying the pinned pnpm (not pnpm's own install error). */
const COREPACK_CRASH = /corepack[^\n]*(?:Internal Error|Error:|TypeError|crash)|Cannot find matching keyid|Error when performing the request to [^\n]*pnpm|(?:Internal Error|Usage Error)[^\n]*pnpm@/i;

/** A failed command and its log -> one retry {command, note} or {venvPython, note}, or null.
 *  `ctx.npmLog`: matching lines from npm's own debug log (~/.npm/_logs), which can hold ERESOLVE when the step
 *  output does not; `ctx.packageManager`: the package.json "packageManager" field of the folder the step ran in. */
export function retryFor(cmd, logText, ctx = {}) {
  const c = String(cmd ?? ""), l = `${logText ?? ""}\n${ctx.npmLog ?? ""}`;
  if (/\beresolve\b/i.test(l) && /\bnpm\s+(?:install|i|ci)\b/.test(c) && !/--legacy-peer-deps/.test(c))
    return { command: c.replace(/\bnpm\s+(?:install|i|ci)\b/g, "$& --legacy-peer-deps"), note: "added --legacy-peer-deps after a peer-dependency conflict (npm then accepts the conflicting versions)" };
  const pin = pinnedPnpm(ctx.packageManager);
  if (pin && COREPACK_CRASH.test(l) && /(^|[\s;&|(])pnpm\s/.test(c) && !/npx\s+-y\s+pnpm@/.test(c))
    return { command: c.replace(/(^|[\s;&|(])pnpm(?=\s)/g, `$1npx -y pnpm@${pin}`), note: `corepack failed; used pnpm ${pin}, the version the repo pins` };
  if (/ERR_PNPM_IGNORED_BUILDS/.test(l) && /(^|[\s;&|])pnpm\s/.test(c) && !/pnpm@9/.test(c))
    return { command: c.replace(/(^|[\s;&|])pnpm(?=\s)/g, "$1npx -y pnpm@9"), note: "used pnpm 9 after pnpm 10 blocked build scripts" };
  if (/\bnpm\s+ci\b/.test(c) && /can only install packages when your package\.json and package-lock|npm ci[^\n]*(?:requires|without) an existing|EUSAGE|Run "npm help ci"|Invalid: lock file|lock file's [^\n]* does not satisfy|Missing: [^\n]* from lock file/i.test(l))
    return { command: c.replace(/\bnpm\s+ci\b/g, "npm install"), note: "used 'npm install' after 'npm ci' refused a missing or out-of-date package-lock.json" };
  if (/node_modules\/\.bin\/[\w.-]+:\s*Permission denied|sh: 1: [\w.-]+: Permission denied/.test(l) && !/chmod \+x node_modules\/\.bin/.test(c))
    return { command: `chmod +x node_modules/.bin/* 2>/dev/null; ${c}`, note: "made the tools in node_modules/.bin runnable after 'Permission denied' (the repo committed them without the run bit)" };
  if (/ERR_OSSL_EVP_UNSUPPORTED|digital envelope routines::unsupported/.test(l) && !/openssl-legacy-provider/.test(c))
    return { command: `export NODE_OPTIONS=--openssl-legacy-provider\n${c}`, note: "set NODE_OPTIONS=--openssl-legacy-provider: this older webpack/react-scripts needs the OpenSSL 1 hash that new Node removed" };
  if (/Could not find a production build|Run `?next build`? before|no such file or directory[^\n]*\b(?:dist|build)\b/i.test(l) && /\b(?:npm|yarn|pnpm)\s+(?:run\s+)?start\b/.test(c) && ctx.hasDev)
    return { command: c.replace(/\b(npm|yarn|pnpm)\s+(?:run\s+)?start\b/, (_, pm) => pm === "npm" ? "npm run dev" : `${pm} dev`), note: "ran the dev script after 'start' needed a production build that the README never makes" };
  if (/No module named '?distutils'?/.test(l))
    return { command: c, venvPython: "3.11", note: "used Python 3.11 after Python 3.12 lacked distutils" };
  return null;
}

/** Python version the repo asks for: .python-version, runtime.txt, or a README "Python 3.x" without "+".
 *  Only 3.8-3.11 count (3.12 is the runner's own). */
export function pythonPin({ pythonVersion, runtime, readme, requiresPython } = {}) {
  const pick = (v, from) => {
    const m = /^3\.(\d+)/.exec(String(v ?? "").trim());
    return m && +m[1] >= 8 && +m[1] <= 11 ? { version: `3.${m[1]}`, from } : null;
  };
  return pick(pythonVersion, ".python-version")
    ?? pick(/python-(3\.\d+)/.exec(String(runtime ?? ""))?.[1], "runtime.txt")
    ?? pick(requiresPythonPick(requiresPython), "pyproject requires-python")
    ?? pick(/\bpython\s*(?:version\s*)?(3\.\d+)(?![\d.+])(?!\s*(?:\+|or\s+(?:higher|later|above|newer)))/i.exec(String(readme ?? ""))?.[1], "README");
}

/** P17 fix 3: the Node major the repo asks for (.nvmrc, .node-version, package.json engines.node), 14..22 only, or
 *  null. An open-ended ">=X" needs no pin (the runner's Node is newer); a range takes its newest allowed major. */
export function nodePin({ nvmrc, nodeVersion, engines } = {}) {
  const exact = (v, from) => {
    const m = /^v?(\d+)(?:\.[\dx*]+){0,2}$/.exec(String(v ?? "").trim());
    return m && +m[1] >= 14 && +m[1] <= 22 ? { version: m[1], from } : null;
  };
  const range = (spec) => {
    const t = String(spec ?? "").trim();
    if (!t || (/>=?\s*\d/.test(t) && !/<|\|\||\^|~/.test(t))) return null;
    const majors = [...t.matchAll(/(?:^|[\s|^~=<>v])(\d+)(?=[.\sx*|]|$)/g)].map((m) => +m[1]).filter((n) => n >= 14 && n <= 22);
    const lt = /<\s*(\d+)/.exec(t);
    const top = lt ? (/<=/.test(t) ? +lt[1] : +lt[1] - 1) : null;
    const ok = top === null ? majors : [...majors, top].filter((n) => n <= top && n >= 14 && n <= 22);
    return ok.length ? { version: String(Math.max(...ok)), from: "package.json engines" } : null;
  };
  return exact(nvmrc, ".nvmrc") ?? exact(nodeVersion, ".node-version") ?? range(engines);
}

/** The `requires-python` value from a pyproject.toml text ([project] table or Poetry's `python = "..."`), or null. */
export function requiresPythonOf(pyproject) {
  const t = String(pyproject ?? "");
  return /^\s*requires-python\s*=\s*["']([^"'\n]{1,80})["']/m.exec(t)?.[1]
    ?? /\[tool\.poetry\.dependencies\][^[]*?^\s*python\s*=\s*["']([^"'\n]{1,80})["']/ms.exec(t)?.[1] ?? null;
}
/** Newest of 3.12..3.8 that a requires-python spec allows, only when it rules out 3.12 (our default); else null. */
export function requiresPythonPick(spec) {
  if (!spec) return null;
  const parts = String(spec).split(",").map((x) => x.trim()).filter(Boolean);
  const cmp = (a, b) => (a[0] - b[0]) || (a[1] - b[1]);
  const ok = (minor) => parts.every((p) => {
    const m = /^(>=|<=|==|!=|~=|>|<|\^|~)?\s*(\d+)(?:\.(\d+|\*))?(?:\.[\d*]+)?$/.exec(p);
    if (!m) return true; // unknown form: no opinion
    const v = [3, minor], w = [+m[2], m[3] === undefined || m[3] === "*" ? null : +m[3]];
    const c = cmp(v, [w[0], w[1] ?? 0]);
    switch (m[1] ?? "==") {
      case ">=": return c >= 0;
      case ">": return w[1] === null ? v[0] > w[0] : c > 0;
      case "<=": return c <= 0;
      case "<": return c < 0;
      case "!=": return w[1] === null ? v[0] !== w[0] : c !== 0;
      case "~=": return c >= 0 && v[0] === w[0];
      case "~": return w[1] === null ? v[0] === w[0] : c === 0;
      case "^": return c >= 0 && v[0] === w[0];
      default: return w[1] === null ? v[0] === w[0] : c === 0;
    }
  });
  if (ok(12)) return null;
  for (const minor of [11, 10, 9, 8]) if (ok(minor)) return `3.${minor}`;
  return null;
}

/** P14 fix 2: a pip install failed because a pinned package has no ready-made build (wheel) for our Python. */
export const PY_BUILD_FAIL = /Failed (?:to )?build(?:ing)? wheel|Could not build wheels|metadata-generation-failed|subprocess-exited-with-error|failed-wheel-build|Getting requirements to build wheel did not run successfully|No matching distribution found for|Cannot import 'setuptools\.build_meta'/i;
/** Requirements the failed pip command installed: `-r <file>` or `pip install .` (pyproject), else null. */
export function pyRequirementsOf(cmd) {
  const c = String(cmd ?? "");
  if (!/\bpip3?\s+install\b|\bpython3?\s+-m\s+pip\s+install\b/.test(c)) return null;
  const r = /(?:^|\s)(?:-r|--requirement)[\s=]+([\w./-]+)/.exec(c);
  if (r) return r[1].includes("..") ? null : r[1];
  return /\binstall\s+(?:-e\s+|--editable\s+)?\.(?:\s|$|\[)/.test(c) ? "pyproject.toml" : null;
}
export const PY_PROBE_VERSIONS = ["3.12", "3.11", "3.10", "3.9"];
const PROBE_MARK = "__CS_PY__=";
/** Shell probe: newest Python (3.12 down to 3.9) whose prebuilt wheels satisfy the unchanged pins. */
export function pyProbeCmd(req) {
  const f = JSON.stringify(String(req));
  return `[ -f ${f} ] || { echo ${PROBE_MARK}missing; exit 0; }; for v in ${PY_PROBE_VERSIONS.join(" ")}; do `
    + `e=$(uv pip compile ${f} --python-version "$v" --only-binary :all: --quiet --no-header -o /dev/null 2>&1) && { echo ${PROBE_MARK}$v; exit 0; }; `
    + `[ "$v" = 3.12 ] && echo "${PROBE_MARK}err=$(printf '%s' "$e" | tr '\n' ' ' | cut -c1-400)"; done; echo ${PROBE_MARK}none`;
}
/** Package named in uv's "no solution" text, or null. */
export function pyBlocker(text) {
  for (const m of String(text ?? "").matchAll(/(?:no versions? of|there is no version of|Because(?: only)?|only)\s+([A-Za-z0-9][\w.-]*(?:[<>=!~]=?[\w.*]+)?)/gi))
    if (!/^(?:the|your|you|requirements?|all|of|only|we|there|no|python)$/i.test(m[1])) return m[1];
  return null;
}
/** Probe output -> {version, pkg} (a version resolves), {none: true, pkg} (none does), or null (probe could not run). */
export function parseProbe(out) {
  const marks = String(out ?? "").split("\n").filter((l) => l.startsWith(PROBE_MARK)).map((l) => l.slice(PROBE_MARK.length).trim());
  const pkg = pyBlocker(marks.find((m) => m.startsWith("err="))?.slice(4));
  const last = marks.filter((m) => !m.startsWith("err=")).pop();
  if (last && PY_PROBE_VERSIONS.includes(last)) return { version: last, pkg };
  if (last === "none") return { none: true, pkg };
  return null;
}
/** The grey line the card shows when no Python 3.12..3.9 has builds for the pins (blame reads it). */
export const noPythonLine = (pkg) => `[coldstart] no Python from 3.12 down to 3.9 has ready-made builds for ${pkg || "a pinned package"}; pins unchanged, we stopped`;

const NODE_RUN = /^(?:npm\s+(?:run\s+)?(?:dev|start|serve|preview)|npm\s+run\s+\S+|(?:yarn|pnpm|bun)\s+(?:run\s+)?(?:dev|start|serve|preview)|npx\s+(?:next|vite|react-scripts)\b)/;
const NODE_INSTALL = /\b(?:npm\s+(?:install|i|ci)|yarn(?:\s+install)?\s*(?:$|&&|;)|pnpm\s+(?:install|i)|bun\s+(?:install|i))\b/;

const NORM_DIR = (base, t) => {
  const out = base === "." ? [] : base.split("/");
  for (const seg of t.replace(/\/+$/, "").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") { if (!out.length) return null; out.pop(); } else out.push(seg);
  }
  return out.join("/") || ".";
};
/** Repo folder a shell is in after these command lines, from `start`; null once a cd goes anywhere unknown. */
export function dirAfter(start, lines) {
  let d = start;
  for (const raw of lines) for (const part of String(raw).split(/\s*(?:&&|;)\s*/)) {
    const m = /^\s*cd\s+(\S+)\s*$/.exec(part);
    if (!m) continue;
    const t = m[1].replace(/^["']|["']$/g, "");
    if (d === null || t.startsWith("/") || t.startsWith("~") || /[$`*?()]/.test(t)) return null;
    d = NORM_DIR(d, t);
  }
  return d;
}

/** The README only runs the app (`npm run dev`) and never installs: install with the folder's lockfile first.
 *  Call it after every other step insertion (missing server step, prose commands) so the run step it guards
 *  is the final one. The folder is where the shell really is at the run line: the step's cwd, or the cwd carried
 *  from earlier `cd` steps (the runner keeps it like one terminal), plus any `cd` lines before the run line in its
 *  own step (then the install runs in a subshell so the carried folder is unchanged). */
export function implicitInstall(steps, files) {
  if (!files) return { steps, notes: [] };
  const lineOf = (s) => String(s.command ?? "").split("\n").findIndex((l) => NODE_RUN.test(l.trim()));
  const i = steps.findIndex((s) => s.kind !== "materialize" && lineOf(s) >= 0);
  if (i < 0) return { steps, notes: [] };
  if (steps.slice(0, i).some((s) => NODE_INSTALL.test(String(s.command ?? "")))) return { steps, notes: [] };
  const lines = String(steps[i].command ?? "").split("\n");
  const k = lineOf(steps[i]);
  if (lines.slice(0, k).some((l) => NODE_INSTALL.test(l))) return { steps, notes: [] };
  // Carried folder before step i: start at the root, each step with an explicit cwd resets it.
  let carried = ".";
  for (const s of steps.slice(0, i)) {
    if (s.kind === "materialize") continue;
    carried = dirAfter(s.cwd && s.cwd !== "." ? s.cwd : carried, String(s.command ?? "").split("\n"));
    if (carried === null) return { steps, notes: [] };
  }
  const base = steps[i].cwd && steps[i].cwd !== "." ? steps[i].cwd : carried;
  const dir = dirAfter(base, lines.slice(0, k));
  if (dir === null) return { steps, notes: [] };
  const at = (f) => files.has(dir === "." ? f : `${dir}/${f}`);
  if (!at("package.json")) return { steps, notes: [] };
  const cmd = at("pnpm-lock.yaml") ? "pnpm install" : at("yarn.lock") ? "yarn install" : at("bun.lockb") || at("bun.lock") ? "bun install"
    : at("package-lock.json") ? "npm ci" : "npm install";
  // Same start folder as the run step; a subshell reaches the run line's folder so the carried folder stays put.
  const rel = dir === base ? "" : posix.relative(base === "." ? "" : base, dir === "." ? "" : dir) || ".";
  const step = setupStep("install dependencies", rel ? `(cd ${/^[\w./-]+$/.test(rel) ? rel : JSON.stringify(rel)} && ${cmd})` : cmd, steps[i].cwd ?? ".");
  return { steps: [...steps.slice(0, i), step, ...steps.slice(i)],
    notes: [`we installed dependencies first ('${cmd}'${dir !== "." ? ` in ${dir}` : ""}; the README shows only the run command)`] };
}

const PUBLIC = /^(?:NEXT_PUBLIC_|VITE_|REACT_APP_|EXPO_PUBLIC_)[A-Z0-9_]+$/;
/** Every missing key is a public browser key, which a dev server starts without. */
export const publicOnlySecrets = (names) => Array.isArray(names) && names.length > 0 && names.every((n) => PUBLIC.test(String(n)));

/** Key names a README assigns (`NAME=value` lines). */
export const readmeKeys = (md) => [...new Set([...String(md ?? "").matchAll(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]{2,})\s*=/gm)].map((m) => m[1]))];

// P17: also drops markdown headings ("#### `npm start`") and trailing shell comments ("npm run dev  # Vite dev server").
const strip = (l) => l.trim().replace(/^#{1,6}\s+/, "").replace(/^(?:\d+[.)]\s+|[-*+]\s+)/, "").replace(/^\$\s+/, "").replace(/^`+|`+$/g, "").replace(/\s+#\s.*$/, "").trim();

// P17: prose labels before the command ("run command: manage.py runserver") are dropped; a bare manage.py gets python.
const unlabel = (l) => l.replace(/^[A-Za-z][A-Za-z ]{0,24}:\s+(?=\S)/, "").replace(/^manage\.py\b/, "python manage.py");

/** The README's own dev-server line, cleaned of list marks, headings, backticks and trailing comments. */
export const readmeServerLine = (readme, isServer) =>
  String(readme ?? "").split("\n").map(strip).map(unlabel).find((l) => l.length < 120 && isServer(l) && !/[|<>]/.test(l)) ?? null;

/** The plan lost the README's dev-server line (the model treated public keys as a blocking secret): put it back
 *  as a server step with placeholder public keys. Only when every missing key is public. */
export function missingServerStep(steps, readme, isServer, secretsNeeded, portOf) {
  if (steps.some((s) => s.kind === "server" || isServer(String(s.command ?? "")))) return null;
  const keys = Array.isArray(secretsNeeded) && secretsNeeded.length ? secretsNeeded : readmeKeys(readme);
  if (!publicOnlySecrets(keys)) return null;
  const line = readmeServerLine(readme, isServer);
  if (!line) return null;
  return {
    step: { title: "Start the dev server (README)", command: line, cwd: ".", kind: "server", ready_url: `http://127.0.0.1:${portOf(line)}/`, timeout_seconds: 300, capture_screenshot: true },
    env: keys.map((k) => `${k}=coldstart-placeholder`),
    note: `started with placeholder public keys (${keys.slice(0, 4).join(", ")}): secrets missing`,
  };
}

const CMD_START = /^(?:npm|npx|yarn|pnpm|bun|pip3?|python3?|py|node|deno|uvicorn|flask|gunicorn|streamlit|go|cargo|make|docker(?:-compose)?)\s/;
/** Commands written inline in prose or list items: "- run `install-req.bat` from the repo directory." */
export function inlineProseCommands(md) {
  const out = [];
  let inFence = false;
  for (const line of String(md ?? "").split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; continue; }
    if (inFence || !/\b(?:run|execute|type|use|start|launch|install)\b/i.test(line)) continue;
    for (const m of line.matchAll(/`([^`\n]{2,120})`/g)) {
      const c = m[1].trim();
      if (CMD_START.test(c) || /^(?:\.\/)?[\w.-]+\.(?:bat|cmd|sh)$/.test(c)) out.push(c);
    }
  }
  return [...new Set(out)].slice(0, 8);
}

/** A simple Windows .bat with only pip/python/cd lines -> shell lines; anything else -> null (not guessed). */
export function batToShell(text) {
  const out = [];
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const t = raw.trim().replace(/^@/, "");
    if (!t || /^(?:echo\b|rem\b|::|pause\b|set\s|title\b|cls\b|exit\b)/i.test(t)) continue;
    const m = /^(pip3?|python3?|py|cd)\s+(.+)$/i.exec(t);
    if (!m) return null;
    const tool = m[1].toLowerCase(), args = m[2].replace(/\\/g, "/").replace(/\s+-3\b/, "");
    out.push(`${tool === "py" || tool === "python" ? "python3" : tool === "pip" ? "pip" : tool} ${args}`.trim());
  }
  return out.length ? out : null;
}
