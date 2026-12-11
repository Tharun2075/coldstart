// Shared helpers for the README-extraction benchmark (eval/). No secrets are read or written here.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const EVAL = join(ROOT, "eval");
export const CACHE = join(EVAL, "cache");

export const loadLabels = (file = "labels.json") => JSON.parse(readFileSync(join(EVAL, file), "utf8"));
export const sha256 = (s) => createHash("sha256").update(s).digest("hex");
export const norm = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

/** README text at a pinned commit, cached under eval/cache/ (gitignored). Same API call as runner/extract.mjs. */
export async function readmeAt(repo, sha) {
  const file = join(CACHE, `${repo.replace("/", "__")}@${sha.slice(0, 12)}.md`);
  if (existsSync(file)) return readFileSync(file, "utf8");
  const headers = { accept: "application/vnd.github.raw+json", "user-agent": "coldstart-eval", "x-github-api-version": "2022-11-28",
    ...(process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) };
  const r = await fetch(`https://api.github.com/repos/${repo}/readme?ref=${sha}`, { headers });
  if (!r.ok) throw new Error(`README ${repo}@${sha}: HTTP ${r.status}`);
  const text = await r.text();
  mkdirSync(CACHE, { recursive: true });
  writeFileSync(file, text);
  return text;
}

/** Commands of a plan, normalised for comparison. */
export const cmds = (steps) => (Array.isArray(steps) ? steps : []).map((s) => norm(typeof s === "string" ? s : s?.command)).filter(Boolean);

/** A README line as a command: drop "$ " / "> " prompts and trailing "# comment". */
export const cleanCmd = (s) => norm(String(s ?? "").replace(/^\s*[$>]\s+/, "").replace(/\s+#\s.*$/, ""));

/** Every labelled command must appear on its stated README line span. Returns a list of problems. */
export async function checkLabels(labels) {
  const problems = [];
  for (const c of labels.cases) {
    const lines = (await readmeAt(c.repo, c.sha)).split("\n");
    for (const s of [...c.required_steps, ...c.optional_steps]) {
      const span = lines.slice(s.lines[0] - 1, s.lines[1]).map(cleanCmd).join(" ");
      if (!span.includes(cleanCmd(s.command))) problems.push(`${c.id} ${c.repo}: "${s.command}" not on L${s.lines.join("-")}`);
    }
  }
  return problems;
}
