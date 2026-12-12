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
    if (SUDO_TOOL.test(line)) { SUDO_TOOL.lastIndex = 0; line = line.replace(SUDO_TOOL, "$1"); notes.push(`dropped 'sudo' from '${t.slice(0, 60)}'`); }
    SUDO_TOOL.lastIndex = 0;
    out.push(line);
  }
  const command = out.join("\n").trim() || "true";
  return { command: notes.length ? command : String(cmd ?? ""), notes };
}

/** A failed command and its log -> one retry {command, note} or {venvPython, note}, or null. */
export function retryFor(cmd, logText) {
  const c = String(cmd ?? ""), l = String(logText ?? "");
  if (/\bERESOLVE\b/.test(l) && /\bnpm\s+(?:install|i|ci)\b/.test(c) && !/--legacy-peer-deps/.test(c))
    return { command: c.replace(/\bnpm\s+(?:install|i|ci)\b/g, "$& --legacy-peer-deps"), note: "added --legacy-peer-deps after peer conflict" };
  if (/ERR_PNPM_IGNORED_BUILDS/.test(l) && /(^|[\s;&|])pnpm\s/.test(c) && !/pnpm@9/.test(c))
    return { command: c.replace(/(^|[\s;&|])pnpm(?=\s)/g, "$1npx -y pnpm@9"), note: "used pnpm 9 after pnpm 10 blocked build scripts" };
  if (/No module named '?distutils'?/.test(l))
    return { command: c, venvPython: "3.11", note: "used Python 3.11 after Python 3.12 lacked distutils" };
  return null;
}

/** Python version the repo asks for: .python-version, runtime.txt, or a README "Python 3.x" without "+".
 *  Only 3.8-3.11 count (3.12 is the runner's own). */
export function pythonPin({ pythonVersion, runtime, readme } = {}) {
  const pick = (v, from) => {
    const m = /^3\.(\d+)/.exec(String(v ?? "").trim());
    return m && +m[1] >= 8 && +m[1] <= 11 ? { version: `3.${m[1]}`, from } : null;
  };
  return pick(pythonVersion, ".python-version")
    ?? pick(/python-(3\.\d+)/.exec(String(runtime ?? ""))?.[1], "runtime.txt")
    ?? pick(/\bpython\s*(?:version\s*)?(3\.\d+)(?![\d.+])(?!\s*(?:\+|or\s+(?:higher|later|above|newer)))/i.exec(String(readme ?? ""))?.[1], "README");
}

const NODE_RUN = /^(?:npm\s+(?:run\s+)?(?:dev|start|serve|preview)|npm\s+run\s+\S+|(?:yarn|pnpm|bun)\s+(?:run\s+)?(?:dev|start|serve|preview)|npx\s+(?:next|vite|react-scripts)\b)/;
const NODE_INSTALL = /\b(?:npm\s+(?:install|i|ci)|yarn(?:\s+install)?\s*(?:$|&&|;)|pnpm\s+(?:install|i)|bun\s+(?:install|i))\b/;

/** The README only runs the app (`npm run dev`) and never installs: install with the folder's lockfile first. */
export function implicitInstall(steps, files) {
  if (!files) return { steps, notes: [] };
  const i = steps.findIndex((s) => NODE_RUN.test(String(s.command ?? "").trim()));
  if (i < 0) return { steps, notes: [] };
  const cwd = steps[i].cwd ?? ".";
  const at = (f) => files.has(cwd === "." ? f : `${cwd}/${f}`);
  if (!at("package.json") || steps.slice(0, i).some((s) => NODE_INSTALL.test(String(s.command ?? "")))) return { steps, notes: [] };
  const cmd = at("pnpm-lock.yaml") ? "pnpm install" : at("yarn.lock") ? "yarn install" : at("bun.lockb") || at("bun.lock") ? "bun install"
    : at("package-lock.json") ? "npm ci" : "npm install";
  return { steps: [...steps.slice(0, i), setupStep("install dependencies", cmd, cwd), ...steps.slice(i)],
    notes: [`we installed dependencies first ('${cmd}'; the README shows only the run command)`] };
}

const PUBLIC = /^(?:NEXT_PUBLIC_|VITE_|REACT_APP_|EXPO_PUBLIC_)[A-Z0-9_]+$/;
/** Every missing key is a public browser key, which a dev server starts without. */
export const publicOnlySecrets = (names) => Array.isArray(names) && names.length > 0 && names.every((n) => PUBLIC.test(String(n)));

/** Key names a README assigns (`NAME=value` lines). */
export const readmeKeys = (md) => [...new Set([...String(md ?? "").matchAll(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]{2,})\s*=/gm)].map((m) => m[1]))];

const strip = (l) => l.trim().replace(/^(?:\d+[.)]\s+|[-*+]\s+)/, "").replace(/^\$\s+/, "").replace(/^`+|`+$/g, "").trim();

/** The plan lost the README's dev-server line (the model treated public keys as a blocking secret): put it back
 *  as a server step with placeholder public keys. Only when every missing key is public. */
export function missingServerStep(steps, readme, isServer, secretsNeeded, portOf) {
  if (steps.some((s) => s.kind === "server" || isServer(String(s.command ?? "")))) return null;
  const keys = Array.isArray(secretsNeeded) && secretsNeeded.length ? secretsNeeded : readmeKeys(readme);
  if (!publicOnlySecrets(keys)) return null;
  const line = String(readme ?? "").split("\n").map(strip).find((l) => l.length < 120 && isServer(l) && !/[|<>]/.test(l));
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
