// Who is at fault for a failed step? Plain rules, decided in the trusted publish job.
//   "readme"       - a README command failed, or the README skips a step it needs
//   "prerequisite" - a tool the README lists as a prerequisite is not on our baseline machine
//   "environment"  - our runner: network/registry, our time limit, a tool missing from our own
//                    baseline, or a step we ran in the wrong place
// The extract model's opinion is never used here; it only appears as blame_note.

/** Tools every ColdStart machine has (kept in step with the workflow's baseline). */
export const BASELINE_TOOLS = ["node", "npm", "npx", "corepack", "pnpm", "pnpx", "yarn", "yarnpkg", "bun", "bunx",
  "python", "python3", "pip", "pip3", "uv", "uvx", "go", "gofmt", "make", "git", "curl", "bash", "sh"];

const NETWORK_RE = /ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|getaddrinfo|socket hang up|Could not resolve host|Temporary failure in name resolution|TLS handshake timeout|i\/o timeout|429 Too Many Requests|toomanyrequests|rate limit(ed| exceeded)?\b|503 Service Unavailable|502 Bad Gateway|ERR_SOCKET_TIMEOUT|network is unreachable|Connection timed out|Read timed out/i;
const DOCKER_RE = /docker\.sock|Cannot connect to the Docker daemon|unable to get image|permission denied while trying to connect to the docker/i;
const INTERACTIVE_RE = /(creation|operation|setup|installation) (was )?cancell?ed|force closed the prompt|not a TTY|ERR_TTY_INIT_FAILED|Inappropriate ioctl for device/i;
const RUN_FILE_RE = /^\s*(?:go run|python3?|node|bun|deno run|ruby)\s+([\w./-]+\.(?:go|py|js|mjs|ts|rb))\b/;
const NO_FILE_RE = /no such file or directory|can't open file|Cannot find module/i;
const SELF_INSTALL_RE = /is in the main module|ENOSELF|Refusing to install package with name/i;

const PLAIN = {
  readme: "README skips a step",
  prerequisite: "needs a tool listed in the README prerequisites",
  environment: "our runner problem",
};

/** Plain one-line reasons for common README-side failures (blame stays "readme"). */
const README_REASONS = [
  [/ERR_PNPM_IGNORED_BUILDS/, "current pnpm blocks this repo's dependency build scripts; the repo pins no pnpm version"],
  [/ERESOLVE|Could not resolve dependency/, "npm cannot resolve the repo's old dependency versions on current Node"],
  [/Missing script/, "package.json has no script with the name the README uses"],
  [/ModuleNotFoundError|No module named/, "a Python package the README never installs"],
  [/Cannot find module|ERR_MODULE_NOT_FOUND/, "a Node module the README never installs"],
  [/(API[_ ]?KEY|token|credentials?)[^\n]*(missing|required|not set|undefined)/i, "the step needs an API key the README does not explain"],
];

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Name of the program the shell or make could not find, or null. */
export function missingTool(log) {
  const text = String(log || "");
  const pats = [
    /(?:^|\n)[^\n]*?(?:sh|bash)(?:: line \d+)?: (?:line \d+: )?([\w.+@/-]+): (?:command )?not found/,
    /(?:^|\n)sh: \d+: ([\w.+@/-]+): not found/,
    /(?:^|\n)make(?:\[\d+\])?: ([\w.+@/-]+): (?:No such file or directory|Command not found)/,
    /(?:^|\n)env: ['‘]?([\w.+@/-]+)['’]?: No such file or directory/,
    /(?:^|\n)([\w.+-]+): command not found/,
  ];
  for (const p of pats) {
    const m = p.exec(text);
    if (m) return m[1].split("/").pop();
  }
  return null;
}

/** Does the README's prerequisites text name this tool? */
export function namedIn(prereqs, tool) {
  if (!prereqs || !tool) return false;
  const alias = { python3: "python", pip3: "pip", "docker-compose": "docker" }[tool] ?? tool;
  return new RegExp(`(^|[^\\w-])(${esc(tool)}|${esc(alias)})([^\\w-]|$)`, "i").test(prereqs);
}

/**
 * @param {{command:string,status:string,exit_code:number|null,log_tail?:string,log?:string}} step  the first failed step
 * @param {{prereqs?:string, repoName?:string, createHints?:string[]}} ctx
 * @returns {{blame:"readme"|"prerequisite"|"environment", reason:string}}
 */
export function decideBlame(step, ctx = {}) {
  const log = String(step?.log_tail ?? step?.log ?? "");
  const cmd = String(step?.command ?? "");
  const repo = String(ctx.repoName ?? "").toLowerCase();
  if (step?.status === "timed_out")
    return { blame: "environment", reason: "our runner: the step hit our 120-second limit" };
  if (step?.status === "interrupted")
    return { blame: "environment", reason: "our runner: the step was interrupted" };
  if (DOCKER_RE.test(log))
    return { blame: "environment", reason: "our runner: no Docker daemon is given to repository code" };
  if (NETWORK_RE.test(log))
    return { blame: "environment", reason: "our runner: network or registry error" };
  if (SELF_INSTALL_RE.test(log))
    return { blame: "environment", reason: "our runner: ran a 'use this library' step inside the library's own folder" };
  if (INTERACTIVE_RE.test(log))
    return { blame: "environment", reason: "our runner: the command asks questions in a terminal and ColdStart has no one to answer them" };
  const runFile = RUN_FILE_RE.exec(cmd);
  if (runFile && NO_FILE_RE.test(log) && (ctx.createHints ?? []).includes(runFile[1].split("/").pop()))
    return { blame: "environment", reason: `our runner: the README asks you to save its example code as ${runFile[1]} first; ColdStart only runs commands` };
  const npx = /^\s*npx\s+(?:-y\s+|--yes\s+)?([@\w./-]+)/.exec(cmd);
  if (npx && step.exit_code === 127 && repo && npx[1].replace(/@[^/]*$/, "").toLowerCase() === repo)
    return { blame: "environment", reason: "our runner: ran the tool inside its own unbuilt source folder" };
  const tool = step?.exit_code === 127 || /not found|No such file or directory/i.test(log) ? missingTool(log) : null;
  if (tool) {
    if (BASELINE_TOOLS.includes(tool))
      return { blame: "environment", reason: `our runner: ${tool} is missing from our baseline` };
    if (namedIn(ctx.prereqs, tool))
      return { blame: "prerequisite", reason: `needs ${tool}, listed in README prerequisites` };
    return { blame: "readme", reason: `README skips a step: ${tool} is never installed` };
  }
  for (const [re, why] of README_REASONS) if (re.test(log)) return { blame: "readme", reason: why };
  return { blame: "readme", reason: `README command failed (exit ${step?.exit_code ?? "?"})` };
}

/** File names the README tells the reader to create or save before running them, e.g. "Save the code above as `main.go`". */
export function createHints(md, commands) {
  const text = String(md || "");
  const out = [];
  for (const c of commands ?? []) {
    const m = RUN_FILE_RE.exec(String(c));
    if (!m) continue;
    const f = m[1].split("/").pop();
    if (new RegExp(`(create|save|saving|paste|put|write|new file|named)[^\\n]{0,80}[\\s\`'"(]${esc(f)}\\b`, "i").test(text)) out.push(f);
  }
  return [...new Set(out)].slice(0, 6);
}

export const blameLabel = (b) => PLAIN[b] ?? null;

/** Prerequisites text from a README: sections titled like "Prerequisites" plus "requires ..." lines. */
export function prerequisitesText(md) {
  const lines = String(md || "").split("\n");
  const keep = [];
  let on = false, level = 0;
  const HEAD = /(prerequisite|requirement|before you (begin|start)|you('ll| will) need|dependencies|system dependencies|what you need)/i;
  for (const line of lines) {
    const h = /^(#{1,6})\s+(.*)/.exec(line);
    if (h) {
      if (HEAD.test(h[2])) { on = true; level = h[1].length; continue; }
      if (on && h[1].length <= level) on = false;
    }
    if (on || /\b(prerequisites?|requires?|required)\b/i.test(line)) keep.push(line);
  }
  return keep.join("\n").slice(0, 4000);
}
