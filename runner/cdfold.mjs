// P10: fixed rules (no model) that keep the README's `cd <dir>` lines as the working folder of the
// steps after them, and that tell whether a README has runnable commands at all.

/** A line that starts with a command a quickstart runs (outside a code block too, e.g. an indented list item). */
export const COMMAND_LINE = /^(?:\d+[.)]\s+|[-*+]\s+)?(?:\$\s+)?`{0,3}((?:cd|npm|npx|yarn|pnpm|bun|pip3?|python3?|py|go|cargo|docker(?:-compose)?|uvicorn|flask|gunicorn|streamlit|node|deno|poetry|pipenv|make|mvn|gradle|\.\/gradlew)\s[^`]*?)`{0,3}\s*$/;
const SHELL_FENCES = ["", "sh", "bash", "shell", "console", "zsh", "shell-session", "powershell", "cmd", "bat"];
// Prose that names the folder for the next command: "inside the client folder", "in the `server` directory".
const PROSE_DIR = /\b(?:inside|in|into|within|to|from|under)\s+(?:the\s+)?[`'"]?([\w][\w.\/-]*)[`'"]?\s+(?:folder|directory|dir)\b/i;

/** README has a fenced shell block with a command in it, or a plain line that starts with a known command. */
export function hasCommandLines(md) {
  let inFence = false, lang = "";
  for (const line of String(md ?? "").split("\n")) {
    const f = /^\s*(```|~~~)\s*([\w-]*)/.exec(line);
    if (f) { if (!inFence) { inFence = true; lang = f[2].toLowerCase(); } else inFence = false; continue; }
    const t = line.trim();
    if (inFence && SHELL_FENCES.includes(lang) && t && !t.startsWith("#") && COMMAND_LINE.test(t.replace(/^\$\s+/, ""))) return true;
    if (!inFence && COMMAND_LINE.test(t)) return true;
  }
  return false;
}

const norm = (p) => {
  const out = [];
  for (const seg of String(p).replace(/\\/g, "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") { if (!out.length) return null; out.pop(); } else out.push(seg);
  }
  return out.join("/") || ".";
};

/** Resolve `cd target` from folder `cur` (repo-relative, "." = root). `dirs` (Set of repo folders, or null when
 *  the tree is unknown) lets a README written for a case-insensitive disk or a "cd server" meant from the
 *  root still land in the folder that exists. Returns null when the target leaves the repo or does not exist. */
export function resolveCd(cur, target, repoName, dirs) {
  let t = String(target).trim().replace(/^["']|["']$/g, "").replace(/\/+$/, "");
  if (!t || t === "~" || t.startsWith("/") || t.startsWith("~") || /[$`;&|<>()*?]/.test(t)) return null;
  // `cd <repo>/client` right after `git clone`: our checkout already is <repo>.
  // P11: also the folder a README `git clone ... my-project` / `create-*` makes, or a `cd` right after `git clone`.
  for (const name of (Array.isArray(repoName) ? repoName : [repoName]).filter(Boolean)) {
    const segs = t.split("/");
    if (segs[0].toLowerCase() === String(name).toLowerCase() && !(dirs && dirs.has(norm(`${cur}/${segs[0]}`) ?? ""))) { t = segs.slice(1).join("/") || "."; break; }
  }
  const shell = norm(cur === "." ? t : `${cur}/${t}`);
  if (!dirs) return shell;
  const pick = (p) => {
    if (p === null) return null;
    if (p === "." || dirs.has(p)) return p;
    const lower = [...dirs].find((d) => d.toLowerCase() === p.toLowerCase());
    return lower ?? null;
  };
  return pick(shell) ?? pick(norm(t)) ?? null;
}

/** For every README line: the folder a reader is in when they reach it. A `cd` line or a "in the X folder"
 *  sentence sets it; a heading starts a fresh terminal (back to the repo root). */
export function readmeCwds(md, repoName, dirs) {
  const lines = String(md ?? "").split("\n"), at = [];
  let cur = ".", inFence = false;
  for (const line of lines) {
    const f = /^\s*(```|~~~)/.exec(line);
    if (f) { inFence = !inFence; at.push(cur); continue; }
    if (!inFence && /^#{1,6}\s/.test(line)) cur = ".";
    at.push(cur);
    const t = line.trim().replace(/^\$\s+/, "");
    const c = COMMAND_LINE.exec(inFence ? t : t)?.[1] ?? (inFence ? t : "");
    const cd = /^cd\s+(\S+)\s*(?:&&.*)?$/.exec(c);
    if (cd) { const r = resolveCd(cur, cd[1], repoName, dirs); if (r) cur = r; continue; }
    if (!inFence) {
      const p = PROSE_DIR.exec(line);
      if (p) { const r = resolveCd(".", p[1], repoName, dirs); if (r && r !== "." && (!dirs || dirs.has(r))) cur = r; }
    }
  }
  return at;
}

const firstLine = (cmd) => String(cmd).split("\n")[0].trim();

/** P11: folders a README reader is in right after cloning or scaffolding, which our checkout already is:
 *  `git clone <url> my-project`, `npx create-x my-project` / `npm create x my-project`, and the `cd X` that is the
 *  next command after a `git clone` line (READMEs write `cd my-project` for "go into what you cloned"). */
export function cloneAliases(md) {
  const out = new Set();
  let afterClone = false, seenCmd = false, prev = "";
  for (const raw of String(md ?? "").split("\n")) {
    const t = raw.trim().replace(/^\$\s+/, "").replace(/^(?:\d+[.)]\s+|[-*+]\s+)/, "").replace(/^`+|`+$/g, "").trim();
    if (!t || /^(```|~~~)/.test(t)) continue;
    if (!COMMAND_LINE.test(t) && !/^cd\s/.test(t) && !/^(?:https?:|git@)/.test(t)) prev = t;
    const clone = /^git\s+clone\s+(?:-\S+\s+)*(\S+)(?:\s+([\w.-]+))?\s*$/.exec(t);
    if (clone) { if (clone[2]) out.add(clone[2]); afterClone = true; seenCmd = true; continue; }
    // P17: a clone block holding only the repo URL (no `git clone`) is still the clone step.
    if (/^(?:https?:\/\/|git@)(?:github\.com|gitlab\.com|bitbucket\.org)[/:][\w.-]+\/[\w.-]+?(?:\.git)?\/?$/.test(t)) { afterClone = true; continue; }
    const create = /^(?:npx\s+(?:--yes\s+)?create-[\w-]+(?:@\S+)?|npm\s+(?:create|init)\s+[\w@/.-]+|yarn\s+create\s+[\w@/.-]+|pnpm\s+create\s+[\w@/.-]+)\s+([\w.-]+)/.exec(t);
    if (create && !create[1].startsWith("-")) { out.add(create[1]); continue; }
    if (!COMMAND_LINE.test(t) && !/^cd\s/.test(t)) continue; // prose between the clone and the next command
    const cd = /^cd\s+([\w.-]+)\s*(?:&&.*)?$/.exec(t);
    // P17: the README's first command is `cd X` under a "navigate to the project directory" line: X is the clone folder.
    const navigate = !seenCmd && cd && /\b(?:clone|cloned|project (?:directory|folder)|repo(?:sitory)? (?:directory|folder)|navigate)\b/i.test(prev);
    if ((afterClone || navigate) && cd && cd[1] !== "." && cd[1] !== "..") out.add(cd[1]);
    afterClone = false; seenCmd = true;
  }
  return [...out];
}

const INSTALL_ONLY = /^(?:npm\s+(?:install|i|ci)|pnpm\s+(?:install|i)|yarn(?:\s+install)?)\s*$/;
const CD_LINE = /^cd\s+([^\s;&|]+)\s*$/;
const CD_AND = /^cd\s+([^\s;&|]+)\s*&&\s*([\s\S]+)$/;

/** Turn README `cd` lines into the working folder of the steps after them, so a dropped or separate
 *  `cd client` can no longer make `npm install` run in the repo root. Leading `cd X` lines of a step (one line
 *  or several, `cd X && cmd` too) become its folder; a `cd` later in a multi-line step moves the folder of the
 *  steps after it. A step the model left at "." takes the folder the README is in at the line where that command
 *  appears. With the repo tree known, a `cd` into a folder absent at that commit is kept as a step (it fails
 *  honestly) and listed in `absent` with the README line, and a bare `npm install` where no package.json exists
 *  is dropped when a later step installs in a folder that has one. Returns {steps, notes, absent}. */
export function foldCd(steps, readme, repoName, dirs = null) {
  const lines = String(readme ?? "").split("\n").map((l) => l.trim().replace(/^\$\s+/, "").replace(/^(?:\d+[.)]\s+|[-*+]\s+)/, "").replace(/^`+|`+$/g, ""));
  const names = [repoName, ...cloneAliases(readme)];
  const at = readmeCwds(readme, names, dirs);
  const out = [], notes = [], absent = [];
  const quoteOf = (target) => lines.find((l) => new RegExp(`^cd\\s+${target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(l)) ?? `cd ${target}`;
  const isAbsent = (target) => dirs && /^[\w.-]+(?:\/[\w.-]+)*$/.test(target) && !/^\.\.?$/.test(target);
  let cur = null, used = new Set(); // cur: folder set by a cd step in the plan itself
  for (const s of steps) {
    if (s.kind === "materialize" || s.setup) { out.push(s); continue; }
    let cwd = s.cwd && s.cwd !== "." ? s.cwd : null;
    const body = String(s.command ?? "").split("\n");
    let stuck = false;
    while (body.length) {
      let L = body[0].trim().replace(/^\$\s+/, "");
      if (!L) { body.shift(); continue; }
      // P19: "cd frontend or backend" names alternatives a reader picks from; run the first that exists.
      const alt = /^cd\s+([\w./-]+(?:\s+or\s+[\w./-]+)+)\s*$/i.exec(L);
      if (alt) {
        const opts = alt[1].split(/\s+or\s+/i);
        const hit = opts.find((o) => resolveCd(cwd ?? cur ?? ".", o, names, dirs));
        if (hit) { notes.push(`README's '${L.slice(0, 60)}' lists alternatives; we ran '${hit}'`); L = `cd ${hit}`; }
      }
      const m = CD_LINE.exec(L) ?? CD_AND.exec(L);
      if (!m) break;
      const r = resolveCd(cwd ?? cur ?? ".", m[1], names, dirs);
      if (!r) {
        if (isAbsent(m[1])) absent.push({ command: L, dir: m[1], quote: quoteOf(m[1]).slice(0, 200) });
        stuck = true; break; // a cd we cannot place stays in the step and fails honestly
      }
      cwd = r;
      if (m[2]) { body[0] = m[2].trim(); break; }
      body.shift();
    }
    let cmd = body.join("\n").trim();
    if (!cmd) { if (cwd) cur = cwd; continue; } // the step was only cd lines: the folder rides on the next steps
    if (!cwd && cur) cwd = cur;
    if (!cwd && !stuck) {
      // The README line this command came from: first unused match.
      const fl = firstLine(cmd);
      const i = lines.findIndex((l, k) => !used.has(k) && l === fl);
      if (i >= 0) { used.add(i); if (at[i] !== ".") { cwd = at[i]; notes.push(`README runs '${fl.slice(0, 60)}' inside '${cwd}'`); } }
    }
    // A `cd` further down a multi-line step moves the folder of the steps after it.
    let after = cwd ?? ".";
    for (const l of body.slice(1)) {
      const m = /^cd\s+([^\s;&|]+)\s*(?:&&.*)?$/.exec(l.trim().replace(/^\$\s+/, ""));
      if (m) { const r = resolveCd(after, m[1], names, dirs); if (r) after = r; }
    }
    out.push({ ...s, command: cmd, cwd: cwd ?? s.cwd ?? "." });
    if (cwd || after !== ".") cur = after;
  }
  // A bare `npm install` where the tree has no package.json fails with ENOENT before the real install runs.
  const files = dirs?.files;
  const kept = files ? out.filter((s, i) => {
    if (!INSTALL_ONLY.test(String(s.command).trim())) return true;
    const pj = (d) => files.has(d === "." ? "package.json" : `${d}/package.json`);
    const d = s.cwd ?? ".";
    if (pj(d)) return true;
    const later = out.slice(i + 1).find((x) => INSTALL_ONLY.test(String(x.command).trim()) && pj(x.cwd ?? "."));
    if (!later) return true;
    notes.push(`README's '${String(s.command).trim()}' in '${d}' has no package.json there at this commit; skipped (the install in '${later.cwd}' follows)`);
    return false;
  }) : out;
  return { steps: kept, notes: [...new Set(notes)].slice(0, 3), absent: absent.slice(0, 3) };
}

// ---- P14 fix 6: a step asks for a file the repo root lacks; the repo has it in exactly one folder ----
const UNIQUE_SKIP = /^(?:node_modules|dist|vendor|venv|__pycache__)$/i;
const PATHISH = /^[\w.@+-]+(?:\/[\w.@+-]+)*$/;

/** The file or manifest one shell line asks for, as written (relative path), or null. */
export function requestedFile(line) {
  const l = String(line).trim().replace(/^\$\s+/, "").replace(/^(?:sudo\s+)?/, "");
  let m;
  if ((m = /^(?:uv\s+)?pip3?\s+install\b.*?\s-r\s*([^\s;&|]+)/.exec(l)) || (m = /^python3?\s+-m\s+pip\s+install\b.*?\s-r\s*([^\s;&|]+)/.exec(l))) return m[1];
  if ((m = /^(?:python3?|py)\s+(?:-u\s+)?([^\s;&|-][^\s;&|]*\.py)\b/.exec(l))) return m[1];
  if ((m = /^streamlit\s+run\s+([^\s;&|]+\.py)\b/.exec(l))) return m[1];
  if ((m = /^node\s+([^\s;&|-][^\s;&|]*\.[cm]?js)\b/.exec(l))) return m[1];
  if ((m = /^go\s+run\s+([^\s;&|-][^\s;&|]*\.go)\b/.exec(l))) return m[1];
  if (/^go\s+(?:run\s+\.|build|mod\s+(?:download|tidy))(?:\s|$)/.test(l)) return "go.mod";
  if ((m = /^uvicorn\s+([A-Za-z_][\w.]*):\w+/.exec(l))) return `${m[1].replace(/\./g, "/")}.py`;
  if (/^(?:npm|pnpm|yarn|bun)\s+(?:install|i|ci|run\b|start|dev)(?:\s|$)|^(?:yarn|pnpm|npm)$/.test(l)) return "package.json";
  if (/^cargo\s+(?:run|build)\b/.test(l)) return "Cargo.toml";
  return null;
}

/** Folders (other than the root) where `file` exists, never inside node_modules, dist, dot folders. */
export function foldersWith(file, files) {
  const out = [];
  for (const f of files) {
    if (!f.endsWith(`/${file}`)) continue;
    const dir = f.slice(0, f.length - file.length - 1);
    if (dir.split("/").some((d) => d.startsWith(".") || UNIQUE_SKIP.test(d))) continue;
    out.push(dir);
  }
  return out;
}

/** A step that asks for a file its folder lacks runs in the ONE folder of the repo that has that file (never when
 *  two folders have it), and later steps in the same folder follow it there unless their folder has their file
 *  and that folder does not. P19: also for steps already in a sub-folder (PekaVengers ran pip in client/, the
 *  file is in server/); the repo root counts as a home then. Returns {steps, notes}. */
export function uniqueFileCd(steps, files) {
  if (!files || !files.size) return { steps, notes: [] };
  const at = (dir, f) => files.has(dir === "." ? f : `${dir}/${f}`);
  const notes = [];
  let carry = null; // {from, to}: steps in `from` follow the moved step to `to`
  const out = steps.map((s) => {
    if (s.kind === "materialize" || s.setup || s.inferred) return s;
    const cwd = s.cwd || ".";
    const lines = String(s.command ?? "").split("\n").map((x) => x.trim()).filter(Boolean);
    if (lines.some((x) => /^cd\b|\bcd\s/.test(x))) { carry = null; return s; } // the step moves itself: leave it alone
    const req = lines.map(requestedFile).filter(Boolean).filter((f) => PATHISH.test(f) && !f.split("/").includes(".."));
    if (carry && carry.from === cwd) {
      if (req.some((f) => at(cwd, f) && !at(carry.to, f))) { carry = null; return s; }
      return { ...s, cwd: carry.to };
    }
    carry = null;
    const first = req[0];
    if (!first || at(cwd, first)) return s;
    if (cwd !== "." && ![...files].some((f) => f.startsWith(`${cwd}/`))) return s; // a missing folder is the README's absent cd, not ours to move
    const homes = [...(cwd !== "." && at(".", first) ? ["."] : []), ...foldersWith(first, files)];
    if (homes.length !== 1) return s; // absent or ambiguous: the step runs as written and fails honestly
    carry = { from: cwd, to: homes[0] };
    const where = cwd === "." ? "at root" : `in ${cwd}/`;
    notes.push(`README runs '${lines.find((x) => requestedFile(x) === first).slice(0, 60)}' ${where}; ${first} is in ${homes[0] === "." ? "the root" : `${homes[0]}/`}, we ran it there`);
    return { ...s, cwd: homes[0] };
  });
  return { steps: out, notes: notes.slice(0, 2) };
}
