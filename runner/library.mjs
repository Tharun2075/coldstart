// P6 runner rules that fix OUR faults, never the proof:
//  1. cloneTarget: the README clones the repo into a folder ("mkdir X; cd X; git clone URL ." or "git clone URL X");
//     our checkout already is that folder, so its mkdir/cd steps are dropped instead of running in an empty folder.
//  2. librarySetup: the README is a library's page ("save this as main.go / app.py, then run it"); the example must
//     run in a fresh project that uses this checkout, not inside the library's own module. ColdStart adds labelled
//     setup steps (setup: true) for that; they are never README steps and a failure in them blames our runner.

export const APP_DIR = "/home/coldstart/app";
export const WS_DIR = "/home/coldstart/ws";
export const MAX_SETUP = 3;

const urlRe = (owner, name) => new RegExp(`^(?:https?://github\\.com/|git@github\\.com:)${owner}/${name}(?:\\.git)?/?$`, "i");
const parts = (cmd) => String(cmd ?? "").split(/\s*(?:&&|;)\s*/).map((x) => x.trim()).filter(Boolean);
const bare = (d) => String(d).replace(/^\.\//, "").replace(/\/$/, "").replace(/^["']|["']$/g, "");

/** Folders the README clones THIS repository into (from shell lines, in order). */
export function cloneTargets(readme, owner, name) {
  const re = urlRe(owner, name), out = new Set();
  let lastCd = null;
  for (const line of String(readme).split("\n")) {
    for (const p of parts(line.replace(/^\s*[$>]\s*/, ""))) {
      const cd = /^cd\s+(\S+)$/.exec(p);
      if (cd) { lastCd = bare(cd[1]); continue; }
      const g = /^git\s+clone\s+(?:--?[\w-]+(?:=\S+)?\s+)*(\S+)(?:\s+(\S+))?$/.exec(p);
      if (!g || !re.test(g[1])) continue;
      const dest = g[2] ? bare(g[2]) : name;
      if (dest === "." || dest === "") { if (lastCd && /^[\w.-]+$/.test(lastCd)) out.add(lastCd); }
      else if (/^[\w.-]+$/.test(dest)) out.add(dest);
    }
  }
  return [...out];
}

/** Drop "mkdir X" / "cd X" for clone-target folders X; a step left empty is removed. */
export function applyCloneTarget(steps, readme, owner, name) {
  const targets = new Set(cloneTargets(readme, owner, name)), notes = [];
  if (!targets.size) return { steps, notes };
  const out = [];
  for (const s of steps) {
    if (s.kind === "materialize") { out.push(s); continue; }
    const kept = parts(s.command).filter((p) => {
      const mk = /^mkdir\s+(?:-p\s+)?(\S+)$/.exec(p), cd = /^cd\s+(\S+)$/.exec(p);
      const hit = (mk && targets.has(bare(mk[1]))) || (cd && targets.has(bare(cd[1])));
      if (hit) notes.push(`README clones this repository into '${bare((mk ?? cd)[1])}'; our checkout is that folder, so '${p}' was not run`);
      return !hit;
    });
    if (!kept.length) continue;
    out.push(kept.length === parts(s.command).length ? s : { ...s, command: kept.join(" && "), title: s.title });
  }
  return { steps: out, notes };
}

/** go.mod text -> module path; pyproject.toml text -> [project] name (import form). */
// Module path is repo text pasted into a shell line: only Go module path characters are accepted.
export function goModule(gomod) {
  const m = /^\s*module\s+(\S+)/m.exec(String(gomod ?? ""))?.[1] ?? null;
  return m && /^[A-Za-z0-9][A-Za-z0-9._~\/-]{0,200}$/.test(m) ? m : null;
}
export function pyName(pyproject) {
  const sec = /^\[project\]\s*$([\s\S]*?)(?=^\[|$(?![\s\S]))/m.exec(String(pyproject ?? ""))?.[1] ?? "";
  const n = /^\s*name\s*=\s*["']([A-Za-z0-9][\w.-]*)["']/m.exec(sec)?.[1];
  return n ? n.toLowerCase().replace(/[-.]/g, "_") : null;
}

const fileText = (s) => Buffer.from(String(s.content_b64 ?? ""), "base64").toString("utf8");
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Which library case applies (or null): go = README example imports / go-gets this module; python = imports this package. */
export function libraryKind(steps, { gomod, pyproject } = {}) {
  const at = steps.findIndex((s) => s.kind === "materialize" || /^\s*go\s+get\b/.test(s.command));
  if (at < 0 || steps.slice(0, at).some((s) => /(^|&&|;)\s*cd\s/.test(s.command))) return null; // nothing to run, or README already moves elsewhere
  const mod = goModule(gomod);
  if (mod) {
    const imp = new RegExp(`"${esc(mod)}(/[^"]*)?"`);
    if (steps.some((s) => (s.kind === "materialize" && /\.go$/.test(s.path) && imp.test(fileText(s)))
      || (s.kind !== "materialize" && new RegExp(`^\\s*go\\s+get\\s+(-\\S+\\s+)*${esc(mod)}(@\\S+)?\\s*$`).test(s.command)))) return { lang: "go", mod };
  }
  const py = pyName(pyproject);
  if (py && !steps.some((s) => s.kind !== "materialize" && /\bpip3?\s+install\b|\buv\s+(add|pip)\b|\bpoetry\s+install\b/.test(s.command))) {
    const imp = new RegExp(`^\\s*(?:from\\s+${py}(?:\\.\\w+)*\\s+import\\b|import\\s+${py}\\b)`, "m");
    if (steps.some((s) => s.kind === "materialize" && /\.py$/.test(s.path) && imp.test(fileText(s)))) return { lang: "python", pkg: py };
  }
  return null;
}

const setupStep = (title, command, timeout = 120) => ({ title: `ColdStart setup (not from the README): ${title}`, command, cwd: ".",
  kind: "command", ready_url: null, timeout_seconds: timeout, capture_screenshot: false, setup: true });

/** Insert the fresh-project setup steps; README steps keep their order and text. */
export function applyLibrarySetup(steps, manifests) {
  const k = libraryKind(steps, manifests);
  if (!k) return { steps, notes: [] };
  if (k.lang === "go") {
    const first = setupStep("fresh Go module that uses this checkout",
      `mkdir -p ${APP_DIR} && cd ${APP_DIR} && go mod init example.com/app && go mod edit -replace ${k.mod}=${WS_DIR}`);
    const out = [first, ...steps];
    const last = out.map((s) => s.kind === "materialize" && /\.go$/.test(s.path)).lastIndexOf(true);
    if (last >= 0) out.splice(last + 1, 0, setupStep("fetch the example's imports", "go mod tidy"));
    return { steps: out, notes: [`README is the page of Go module ${k.mod}: its example ran in a fresh module (${APP_DIR}) using this checkout`] };
  }
  const first = setupStep("fresh folder with this checkout installed",
    `mkdir -p ${APP_DIR} && cd ${APP_DIR} && python3 -m pip install --user --break-system-packages ${WS_DIR}`, 120);
  return { steps: [first, ...steps], notes: [`README is the page of Python package ${k.pkg}: its example ran in a fresh folder (${APP_DIR}) with this checkout installed`] };
}

/** 3. readmeProbe: the README tells the reader which local page to open ("visit http://localhost:8080/ping").
 *  A server step probed at "/" on that port is probed at the README's page instead; still needs a real HTTP answer. */
export function readmeProbe(steps, readme) {
  const notes = [];
  const out = steps.map((s) => {
    if (s.kind !== "server" || !s.ready_url) return s;
    let u; try { u = new URL(s.ready_url); } catch { return s; }
    if (u.pathname !== "/" || u.search) return s;
    const re = new RegExp(`https?://(?:localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0):${u.port}(/[A-Za-z0-9._~/-]*[A-Za-z0-9_~-])`, "g");
    const paths = [...new Set([...String(readme).matchAll(re)].map((x) => x[1]))];
    if (paths.length !== 1) return s; // none, or ambiguous: keep "/"
    notes.push(`README says to open ${u.hostname}:${u.port}${paths[0]}; that page was probed instead of '/'`);
    return { ...s, ready_url: `${u.protocol}//${u.host}${paths[0]}` };
  });
  return { steps: out, notes };
}
