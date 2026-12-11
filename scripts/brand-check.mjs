// Every colour the site ships must be a BRAND.lock token (light, dark, chart, lane or allow_external), verbatim.
// Scans web/ (CSS, HTML, JS, SVG) and README.md for hex, rgb()/hsl() and named colours in colour properties.
// Usage: node scripts/brand-check.mjs   (exit 0 pass, 1 violations)
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;

export function lockColours(lock) {
  const out = new Set();
  const walk = (v) => {
    if (typeof v === "string" && /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(v)) out.add(v.toUpperCase());
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  for (const k of ["lane", "light", "dark", "chart", "allow_external"]) walk(lock[k]);
  return out;
}

const NAMED = /\b(?:color|background(?:-color)?|fill|stroke|border(?:-\w+)?-color|outline-color|stop-color)\s*[:=]\s*["']?(white|black|red|green|blue|gray|grey|yellow|orange|purple|pink|navy|teal|silver|maroon|lime|aqua|fuchsia|olive)\b/gi;
const expand = (h) => (h.length === 4 ? "#" + [...h.slice(1)].map((c) => c + c).join("") : h).toUpperCase();

/** Colour literals in one file's text that are not lock tokens: [{line, literal}]. */
export function offLock(text, tokens) {
  const bad = [];
  text.split("\n").forEach((l, i) => {
    const line = l.replace(/&#x?[0-9a-f]+;/gi, ""); // HTML entities are not colours
    for (const m of line.matchAll(/(?<![\w&])#([0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3})\b/gi)) {
      if (/(?:url\(|href=|id=)\S*$/i.test(line.slice(0, m.index))) continue; // fragment links, not colours
      if (!tokens.has(expand(m[0]).slice(0, 7))) bad.push({ line: i + 1, literal: m[0] });
    }
    for (const m of line.matchAll(/\b(?:rgba?|hsla?)\([^)]*\)/gi)) bad.push({ line: i + 1, literal: m[0] });
    for (const m of line.matchAll(NAMED)) bad.push({ line: i + 1, literal: m[0] });
  });
  return bad;
}

export function scan(root = ROOT, lockPath = join(root, "BRAND.lock")) {
  const tokens = lockColours(JSON.parse(readFileSync(lockPath, "utf8")));
  const files = [];
  const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); statSync(p).isDirectory() ? walk(p) : files.push(p); } };
  walk(join(root, "web"));
  files.push(join(root, "README.md"));
  const checked = files.filter((f) => /\.(css|html|js|svg|md)$/.test(f) && !/\.min\./.test(f));
  const problems = checked.flatMap((f) => offLock(readFileSync(f, "utf8"), tokens).map((b) => ({ file: relative(root, f), ...b })));
  return { tokens: tokens.size, files: checked.map((f) => relative(root, f)), problems };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const r = scan();
  for (const p of r.problems) console.log(`OFF-LOCK ${p.file}:${p.line} ${p.literal}`);
  console.log(`brand-check (repo): ${r.problems.length ? "FAIL" : "PASS"} ${r.files.length} files against ${r.tokens} BRAND.lock colours, ${r.problems.length} off-lock`);
  process.exit(r.problems.length ? 1 : 0);
}
