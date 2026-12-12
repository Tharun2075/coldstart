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
  if (repoName) {
    const segs = t.split("/");
    if (segs[0].toLowerCase() === String(repoName).toLowerCase() && !(dirs && dirs.has(norm(`${cur}/${segs[0]}`) ?? ""))) t = segs.slice(1).join("/") || ".";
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

/** Turn README `cd` lines into the working folder of the steps after them, so a dropped or separate
 *  `cd client` can no longer make `npm install` run in the repo root. Steps whose command is only `cd X`
 *  are removed; `cd X && cmd` becomes cmd in X; a step the model left at "." takes the folder the README
 *  is in at the line where that command appears. Returns {steps, notes}. */
export function foldCd(steps, readme, repoName, dirs = null) {
  const lines = String(readme ?? "").split("\n").map((l) => l.trim().replace(/^\$\s+/, "").replace(/^(?:\d+[.)]\s+|[-*+]\s+)/, "").replace(/^`+|`+$/g, ""));
  const at = readmeCwds(readme, repoName, dirs);
  const out = [], notes = [];
  let cur = null, used = new Set(); // cur: folder set by a cd step in the plan itself
  for (const s of steps) {
    if (s.kind === "materialize" || s.setup) { out.push(s); continue; }
    let cmd = String(s.command ?? "");
    const only = /^\s*cd\s+(\S+)\s*$/.exec(cmd);
    if (only) {
      const r = resolveCd(cur ?? (s.cwd && s.cwd !== "." ? s.cwd : "."), only[1], repoName, dirs);
      if (r) { cur = r; continue; } // the folder now rides on the next steps
      out.push(s); continue;        // a cd we cannot place stays a step and fails honestly
    }
    let cwd = s.cwd && s.cwd !== "." ? s.cwd : null;
    const pre = /^\s*cd\s+([^\s;&|]+)\s*&&\s*([\s\S]+)$/.exec(cmd);
    if (pre) {
      const r = resolveCd(cwd ?? cur ?? ".", pre[1], repoName, dirs);
      if (r) { cwd = r; cmd = pre[2].trim(); }
    }
    if (!cwd && cur) cwd = cur;
    if (!cwd) {
      // The README line this command came from: first unused match.
      const fl = firstLine(cmd);
      const i = lines.findIndex((l, k) => !used.has(k) && l === fl);
      if (i >= 0) { used.add(i); if (at[i] !== ".") { cwd = at[i]; notes.push(`README runs '${fl.slice(0, 60)}' inside '${cwd}'`); } }
    }
    out.push({ ...s, command: cmd, cwd: cwd ?? s.cwd ?? "." });
    if (cwd) cur = cwd;
  }
  return { steps: out, notes: [...new Set(notes)].slice(0, 2) };
}
