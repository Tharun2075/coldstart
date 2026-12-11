// "materialize" steps: write a file whose content is copied byte-for-byte from a README code fence.
// Many quickstarts say "save this as app.py" (Flask) or "Save the code above as main.go" (Gin) and then run it.
// The extract model may only CHOOSE such a step (kind + path); it never supplies the bytes. The trusted extract job
// finds the fence the README itself ties to that file name, copies the raw README bytes and records their sha256;
// the unprivileged execute job re-checks the hash and writes the file as the `coldstart` user; publish re-checks
// the hash against the README GitHub serves at the same commit.
import { createHash } from "node:crypto";

export const MAX_FILES = 3;
export const MAX_FILE_BYTES = 16 * 1024;

const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A safe relative path inside the work folder, or an error string. */
export function pathProblem(p) {
  if (typeof p !== "string" || !p) return "no file name";
  if (p.length > 200) return "file name too long";
  if (p.startsWith("/") || /^[A-Za-z]:/.test(p)) return "absolute path";
  if (/[\\\0\n\r]/.test(p)) return "bad character in path";
  if (!/^[\w./+-]+$/.test(p)) return "bad character in path";
  const parts = p.split("/");
  if (parts.includes("..")) return "path leaves the work folder (..)";
  if (parts.some((x) => x === "" || x === ".")) return "empty path segment";
  if (parts.some((x) => x.startsWith(".") && x !== ".env.example")) return "dotfiles are not written (only .env.example)";
  return null;
}

/** Column-0 fenced code blocks with exact byte ranges of their content (from the start of the first content line to
 *  the start of the closing fence line). Indented fences are listed with indent>0 and never copied. */
export function fences(buf) {
  const text = buf.toString("utf8");
  const lines = text.split("\n");
  const out = [];
  let off = 0, open = null;
  const starts = lines.map((l) => { const s = off; off += Buffer.byteLength(l, "utf8") + 1; return s; });
  lines.forEach((raw, i) => {
    const line = raw.replace(/\r$/, "");
    if (!open) {
      const m = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
      if (m && !(m[2][0] === "`" && m[3].includes("`"))) open = { i, indent: m[1].length, mark: m[2], info: m[3].trim() };
      return;
    }
    const c = /^( {0,3})(`{3,}|~{3,})\s*$/.exec(line);
    if (c && c[2][0] === open.mark[0] && c[2].length >= open.mark.length) {
      out.push({ open_line: open.i + 1, close_line: i + 1, first_line: open.i + 2, last_line: i, indent: open.indent,
        info: open.info, byte_start: starts[open.i + 1], byte_end: starts[i] });
      open = null;
    }
  });
  return { fences: out, lines: lines.map((l) => l.replace(/\r$/, "")) };
}

const nameRe = (p) => new RegExp(`(^|[\\s\`'"(\\[:*])${esc(p)}($|[\\s\`'"),.:;!*\\]])`);
const COMMENT = /^\s*(#|\/\/|<!--|--|;|\/\*|%)/;

/** How the README ties this fence to file `p`: "header" (info string or a first-line comment), "before" (the prose or
 *  heading right before the fence), "after" ("Save the code above as p" right after it), or null. */
export function anchorOf(f, lines, p) {
  const re = nameRe(p);
  if (re.test(` ${f.info} `)) return "header";
  const first = f.first_line <= f.last_line ? lines[f.first_line - 1] : "";
  if (COMMENT.test(first) && re.test(first)) return "header";
  let seen = 0;
  for (let n = f.open_line - 1; n >= 1 && seen < 2; n--) {
    const l = lines[n - 1];
    if (!l.trim()) continue;
    if (/^\s*(`{3,}|~{3,})/.test(l)) break; // another block ends here
    seen++;
    if (re.test(l) && !/\b(above|previous)\b/i.test(l)) return "before"; // "save the code above as X" points up, not down
  }
  seen = 0;
  for (let n = f.close_line + 1; n <= lines.length && seen < 3; n++) {
    const l = lines[n - 1];
    if (!l.trim()) continue;
    if (/^\s*(`{3,}|~{3,})/.test(l)) break;
    seen++;
    if (re.test(l) && /\b(above|previous)\b/i.test(l)) return "after";
  }
  return null;
}

/**
 * Turn a model's {kind:"materialize", path, title?, content?} into a checked step, or {error}.
 * The written bytes are ALWAYS the README's own fence bytes; a model `content` is only used to pick between fences
 * and must equal one of them, else the step is rejected as invented.
 */
export function materializeStep(s, readmeBuf) {
  const path = typeof s?.path === "string" ? s.path.trim().replace(/^\.\/+/, "") : "";
  const bad = pathProblem(path);
  if (bad) return { error: `materialize ${String(s?.path).slice(0, 80)}: ${bad}` };
  const { fences: all, lines } = fences(readmeBuf);
  const tied = all.map((f) => ({ f, anchor: anchorOf(f, lines, path) })).filter((x) => x.anchor);
  if (!tied.length) return { error: `materialize ${path}: no README code block is tied to this file name` };
  let pick = tied;
  if (typeof s.content === "string") {
    const want = s.content.replace(/\s+$/, "");
    pick = tied.filter(({ f }) => readmeBuf.subarray(f.byte_start, f.byte_end).toString("utf8").replace(/\s+$/, "") === want);
    if (!pick.length) return { error: `materialize ${path}: content is not a README code block (model-invented content refused)` };
  }
  if (pick.length > 1) return { error: `materialize ${path}: ${pick.length} README code blocks name this file; ambiguous` };
  const { f, anchor } = pick[0];
  if (f.indent > 0) return { error: `materialize ${path}: indented code block; not copied byte-for-byte` };
  const bytes = readmeBuf.subarray(f.byte_start, f.byte_end);
  if (!bytes.length) return { error: `materialize ${path}: empty code block` };
  if (bytes.length > MAX_FILE_BYTES) return { error: `materialize ${path}: ${bytes.length} bytes is over the ${MAX_FILE_BYTES}-byte limit` };
  const hash = sha256(bytes);
  const lines_ = [f.first_line, f.last_line];
  return { step: { title: `Save the README's code as ${path}`.slice(0, 120),
    command: `write ${path} (README lines ${lines_[0]}–${lines_[1]}, sha256 ${hash.slice(0, 12)})`,
    cwd: ".", kind: "materialize", path, sha256: hash, bytes: bytes.length, readme_lines: lines_,
    readme_bytes: [f.byte_start, f.byte_end], anchor, content_b64: bytes.toString("base64"), timeout_seconds: 10 } };
}

/** Execute/publish side: the step's bytes are within limits and hash to the recorded sha256. Returns Buffer or error. */
export function checkContent(s) {
  if (pathProblem(s?.path)) return { error: `unsafe path: ${pathProblem(s?.path)}` };
  if (!/^[0-9a-f]{64}$/.test(String(s?.sha256))) return { error: "no sha256" };
  const b = Buffer.from(String(s?.content_b64 ?? ""), "base64");
  if (!b.length || b.length > MAX_FILE_BYTES) return { error: `size ${b.length} outside 1..${MAX_FILE_BYTES}` };
  if (sha256(b) !== s.sha256) return { error: "content does not match the recorded sha256" };
  return { bytes: b };
}

/** Publish side: the recorded README byte range still hashes to the step's sha256 in the README GitHub serves. */
export function matchesReadme(s, readmeBuf) {
  const [a, z] = Array.isArray(s?.readme_bytes) ? s.readme_bytes : [];
  if (!Buffer.isBuffer(readmeBuf) || !Number.isInteger(a) || !Number.isInteger(z) || a < 0 || z > readmeBuf.length || a >= z) return false;
  return sha256(readmeBuf.subarray(a, z)) === s.sha256;
}

/** Public/card metadata for a materialize step (never the content). */
export const fileMeta = (s) => s?.kind === "materialize"
  ? { path: s.path, lines: s.readme_lines, sha256: s.sha256, bytes: s.bytes, anchor: s.anchor ?? null } : null;
