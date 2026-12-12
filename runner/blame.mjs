// Who is at fault for a failed step? Plain rules, decided in the trusted publish job.
//   "readme"       - a README command failed, or the README skips a step it needs
//   "prerequisite" - a tool the README lists as a prerequisite is not on our baseline machine
//   "environment"  - our runner: network/registry, our time limit, a tool missing from our own
//                    baseline, a step we ran in the wrong place, or our extraction missed a README
//                    step. The card shows these as grey "Not decided", never as a red failure.
// The extract model's opinion is never used here; it only appears as blame_note.
// README blame needs evidence: the trusted extract job scans the FULL README (readmeEvidence) and
// a "never installed" blame is only kept when no README line installs the tool; the README lines
// that prove the blame are quoted on the card.

/** Tools every ColdStart machine has (kept in step with the workflow's baseline). */
export const BASELINE_TOOLS = ["node", "npm", "npx", "corepack", "pnpm", "pnpx", "yarn", "yarnpkg", "bun", "bunx",
  "python", "python3", "pip", "pip3", "uv", "uvx", "go", "gofmt", "make", "git", "curl", "bash", "sh"];

const NETWORK_RE = /\b(?:ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN)\b|getaddrinfo|socket hang up|Could not resolve host|Temporary failure in name resolution|TLS handshake timeout|i\/o timeout|429 Too Many Requests|toomanyrequests|rate limit(ed| exceeded)?\b|503 Service Unavailable|502 Bad Gateway|ERR_SOCKET_TIMEOUT|network is unreachable|Connection timed out|Read timed out/i;
const DOCKER_RE = /docker\.sock|Cannot connect to the Docker daemon|unable to get image|permission denied while trying to connect to the docker/i;
const INTERACTIVE_RE = /(creation|operation|setup|installation) (was )?cancell?ed|force closed the prompt|not a TTY|ERR_TTY_INIT_FAILED|Inappropriate ioctl for device/i;
const RUN_FILE_RE = /^\s*(?:go run|python3?|node|bun|deno run|ruby)\s+([\w./-]+\.(?:go|py|js|mjs|ts|rb))\b/;
const NO_FILE_RE = /no such file or directory|can't open file|Cannot find module/i;
const SELF_INSTALL_RE = /is in the main module|ENOSELF|Refusing to install package with name/i;
/** Go: a "your first app" file saved inside the library's own folder sits next to the library package. */
const GO_TWO_PACKAGES_RE = /found packages \w+ \([\w.-]+\.go\) and main \([\w.-]+\.go\)/;

const PLAIN = {
  readme: "README skips a step",
  prerequisite: "needs a tool listed in the README prerequisites",
  environment: "not decided: our runner could not finish",
};

/** Lines anywhere in a README that install something (inside or outside code fences). */
export const INSTALL_LINE_RE = /\b(?:pip3?|python3? -m pip|uv pip|pipx) install\b|\buv (?:sync|add|tool install)\b|\bpoetry install\b|\bpipenv install\b|\bconda install\b|\b(?:npm|pnpm|yarn|bun) (?:i|install|ci|add)\b|^\s*(?:\$\s*)?(?:yarn|pnpm i)\s*$|\bgo (?:install|get|mod download)\b|\bmake install\b|\bcargo install\b|\bbundle install\b|\bbrew install\b|\bapt(?:-get)? install\b/i;
/** A dependency install for the whole project (no package named): may well bring the missing tool. */
const GENERIC_INSTALL_RE = /\b(?:npm|pnpm|yarn|bun) (?:i|install|ci)\s*(?:$|&&|;|#)|^\s*(?:\$\s*)?(?:yarn|pnpm i)\s*$|\bpip3? install (?:-r|-e|\.)|\buv sync\b|\bpoetry install\b|\bpipenv install\b|\bgo mod download\b|\bmake install\b|\bbundle install\b/i;
/** "save this as app.py", "Save the code above as `main.go`", "create a file named server.js". */
const SAVE_RE = /(?:save|saving|paste|put|write|create)[^\n]{0,60}?(?:\bas|\bin|\binto|named|called)\s+[`'"(]?([\w./-]+\.(?:py|js|mjs|cjs|ts|go|rb))\b/i;
const cleanLine = (l) => l.trim().replace(/^(?:\$|>|#)\s+/, "").slice(0, 200);
const normCmd = (x) => String(x).replace(/^\s*\$\s+/, "").replace(/\s+/g, " ").trim();

/**
 * Evidence from the FULL README text, computed in the trusted extract job (no code runs):
 * install lines, "save this as <file>" hints, and where each extracted command appears.
 * @returns {{installs:{n:number,text:string}[], saves:{n:number,text:string,file:string}[], steps:{n:number,text:string}[][]}}
 */
export function readmeEvidence(md, commands = []) {
  const lines = String(md || "").split("\n");
  const installs = [], saves = [];
  lines.forEach((l, i) => {
    if (INSTALL_LINE_RE.test(l) && installs.length < 40) installs.push({ n: i + 1, text: cleanLine(l) });
    const s = SAVE_RE.exec(l);
    if (s && saves.length < 10) saves.push({ n: i + 1, text: cleanLine(l), file: s[1].split("/").pop() });
  });
  const steps = commands.map((c) => {
    const want = normCmd(c);
    const hits = [];
    lines.forEach((l, i) => { if (hits.length < 2 && want && normCmd(l).includes(want)) hits.push({ n: i + 1, text: cleanLine(l) }); });
    return hits;
  });
  return { installs, saves, steps };
}

/** README install lines for this tool (named, or a whole-project install) that ColdStart did not run. */
export function missedInstalls(tool, evidence, ranCommands = []) {
  const ran = new Set(ranCommands.map(normCmd));
  const named = tool ? new RegExp(`(^|[^\\w-])${esc(tool)}([^\\w-]|$)`, "i") : null;
  return (evidence?.installs ?? []).filter((l) =>
    !ran.has(normCmd(l.text)) && ((named && named.test(l.text)) || GENERIC_INSTALL_RE.test(l.text))).slice(0, 3);
}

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
 * @param {{index?:number,command:string,status:string,exit_code:number|null,log_tail?:string,log?:string}} step  the first failed step
 * @param {{prereqs?:string, repoName?:string, createHints?:string[], evidence?:ReturnType<typeof readmeEvidence>, ran?:string[]}} ctx
 *   evidence = readmeEvidence() of the FULL README from the extract job; ran = commands of the steps that ran.
 * @returns {{blame:"readme"|"prerequisite"|"environment", reason:string, evidence?:{n:number,text:string}[], evidence_note?:string}}
 */
export function decideBlame(step, ctx = {}) {
  const r = decideBlameCore(step, ctx);
  const ev = ctx.evidence;
  if (!ev) return r;
  const at = (ev.steps ?? [])[step?.index ?? -1] ?? [];
  // README blame needs evidence: the README lines with the failing command, plus a full-README check.
  if (r.blame === "readme") {
    const tool = r.tool;
    const missed = r.never ? missedInstalls(tool, ev, ctx.ran ?? []) : [];
    if (missed.length) return { blame: "environment",
      reason: `our step extraction missed a README step: the README installs ${tool ? `${tool} ` : "dependencies "}on line ${missed.map((l) => l.n).join(", ")}, which ColdStart did not run`,
      evidence: missed, evidence_note: "extraction missed a README step" };
    const wrote = ctx.wrote ?? []; // files a materialize step already wrote from the README: no "could not save" excuse
    const save = (ev.saves ?? []).find((sv) => at.length && sv.n < at[0].n && !wrote.includes(sv.file) && !INSTALL_LINE_RE.test(String(step?.command)));
    if (save) return { blame: "environment",
      reason: `our runner could not save the README's example code as ${save.file} first; ColdStart only runs commands`,
      evidence: [save, ...at].slice(0, 3),
      evidence_note: r.never ? `Also: no line in the full README installs ${tool ?? "it"}.` : undefined };
    return { blame: "readme", reason: r.reason, evidence: at.slice(0, 3),
      evidence_note: r.never ? `Checked the full README (${(ev.installs ?? []).length} install line${(ev.installs ?? []).length === 1 ? "" : "s"}): no line installs ${tool ?? "it"}.` : undefined,
      // P5: the needed install is absent from the FULL README text (the "never installed" rule held). One of the
      // conditions for a red verdict on a third-party repository (see thirdPartyRedProof in src/validate.ts).
      ...(r.never ? { absent_in_full_readme: true } : {}) };
  }
  return { ...strip(r), ...(at.length ? { evidence: at.slice(0, 2) } : {}) };
}
const strip = ({ blame, reason }) => ({ blame, reason });

/** Rule order without README evidence; `never` marks "never installed" blames that need the full-README check. */
function decideBlameCore(step, ctx) {
  const log = String(step?.log_tail ?? step?.log ?? "");
  const cmd = String(step?.command ?? "");
  const repo = String(ctx.repoName ?? "").toLowerCase();
  if (step?.setup)
    return { blame: "environment", reason: "a ColdStart setup step (not from the README) failed: our runner's fault, not the README's" };
  if (step?.kind === "materialize")
    return { blame: "environment", reason: "our runner could not write the README's example file (see the step log)" };
  if (step?.kind === "server" && step?.status === "failed" && step?.http_status >= 500)
    return { blame: "environment", reason: `the server answered HTTP ${step.http_status} at ${step.ready_url_hit || step.ready_url}: the app started but errored; not proven to be the README's fault` };
  if (step?.status === "timed_out")
    return { blame: "environment", reason: "our runner could not finish the step within our 120-second limit" };
  if (step?.status === "interrupted")
    return { blame: "environment", reason: "our runner could not finish the step (it was interrupted)" };
  if (DOCKER_RE.test(log))
    return { blame: "environment", reason: "our runner could not give the step a Docker daemon (none is given to repository code)" };
  // P14 fix 2: our Python probe found no Python 3.12..3.9 with ready-made builds for the README's pins.
  const noPy = /\[coldstart\] no Python from 3\.12 down to 3\.9 has ready-made builds for (.{1,120}?); pins unchanged/.exec(log);
  if (noPy)
    return { blame: "environment", reason: `our runner could not find a Python (3.12 down to 3.9) with ready-made builds for ${noPy[1]}; the pins were kept as written, so this is not decided` };
  if (NETWORK_RE.test(log))
    return { blame: "environment", reason: "our runner could not reach the network or package registry" };
  if (SELF_INSTALL_RE.test(log))
    return { blame: "environment", reason: "our runner could not run a 'use this library' step inside the library's own folder" };
  if (GO_TWO_PACKAGES_RE.test(log))
    return { blame: "environment", reason: "our runner could not run a 'your first app' example inside the library's own folder: Go sees the library and the example as two packages there" };
  if (INTERACTIVE_RE.test(log))
    return { blame: "environment", reason: "our runner could not answer the command's interactive prompts (no terminal, no one to answer)" };
  const runFile = RUN_FILE_RE.exec(cmd);
  if (runFile && NO_FILE_RE.test(log) && (ctx.createHints ?? []).includes(runFile[1].split("/").pop()) && !(ctx.wrote ?? []).includes(runFile[1].split("/").pop()))
    return { blame: "environment", reason: `our runner could not save the README's example code as ${runFile[1]} first; ColdStart only runs commands` };
  const npx = /^\s*npx\s+(?:-y\s+|--yes\s+)?([@\w./-]+)/.exec(cmd);
  if (npx && step.exit_code === 127 && repo && npx[1].replace(/@[^/]*$/, "").toLowerCase() === repo)
    return { blame: "environment", reason: "our runner could not run the tool inside its own unbuilt source folder" };
  const tool = step?.exit_code === 127 || /not found|No such file or directory/i.test(log) ? missingTool(log) : null;
  if (tool) {
    if (BASELINE_TOOLS.includes(tool))
      return { blame: "environment", reason: `our runner could not provide ${tool}, which is missing from our baseline` };
    if (namedIn(ctx.prereqs, tool))
      return { blame: "prerequisite", reason: `needs ${tool}, listed in README prerequisites` };
    return { blame: "readme", reason: `README skips a step: ${tool} is never installed`, never: true, tool };
  }
  const mod = /No module named '?([\w.-]+)|Cannot find (?:module|package) '([@\w./-]+)'/.exec(log);
  for (const [re, why] of README_REASONS) if (re.test(log))
    return { blame: "readme", reason: why, never: /never installs/.test(why), tool: mod ? (mod[1] || mod[2]).split(".")[0] : null };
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
