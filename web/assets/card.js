// Live status + evidence card. Every repository-derived string goes through textContent.
const app = document.getElementById("app");
const id = (location.pathname.match(/^\/(?:c|run)\/([a-z0-9-]{4,40})/) || [])[1];
const TERMINAL = ["passed", "failed", "incomplete", "no_quickstart", "error"];
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
const typed = new Set(); // step indexes whose command already typed in
const started = Date.now();
let timer = null, lastVersion = -1, failures = 0;

function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") n.className = v; else if (k === "text") n.textContent = v; else n.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null) n.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return n;
}

const STATUS_TEXT = {
  queued: "Queued: waiting for a clean GitHub Actions machine…",
  running: "Running the README on the clean machine…",
};
const CHIP = { pending: "waiting", running: "running", passed: "passed", failed: "failed", timed_out: "timed out", not_run: "not run", interrupted: "interrupted" };
// ANSI colour codes from tool output are noise in a log tail.
const clean = (s) => String(s || "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
const secs = (ms) => (ms == null ? "" : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);

function verdict(p) {
  const v = p.started_cold;
  const word = v === "yes" ? "yes" : v === "no" ? "no" : v === "incomplete" ? "incomplete" : "…";
  const cls = v || "pending";
  const h = el("h1", {}, "Started cold: ", el("span", { class: "word", text: word }));
  const sec = el("section", {}, el("div", { class: `verdict ${cls}` }, h));
  if (!TERMINAL.includes(p.status)) sec.append(el("p", { class: "status-line" }, el("span", { class: "pulse", "aria-hidden": "true" }), STATUS_TEXT[p.status] || p.status));
  else if (p.status === "no_quickstart") sec.append(el("p", { class: "status-line", text: "No runnable quickstart commands were found in the README, so nothing was run." }));
  if (p.error && p.status !== "passed") sec.append(el("p", { class: "state-msg", text: p.error }));
  if (p.needs_review) sec.append(el("p", { class: "state-msg error", text: "Another run of this commit finished at the same time; this card is flagged for a human check." }));

  const dl = el("dl", { class: "meta" });
  const add = (k, v) => { if (v) dl.append(el("dt", { text: k }), el("dd", {}, v)); };
  const repo = p.repo || {};
  add("Repository", el("a", { href: repo.url, rel: "noopener", text: `${repo.owner}/${repo.name}` }));
  if (repo.sha) add("Commit", el("a", { href: `${repo.url}/tree/${repo.sha}`, rel: "noopener", text: repo.sha }));
  const ex = p.extraction;
  if (ex && ex.provider) add("Steps read by", ex.provider === "rule-based extractor" ? "rule-based extractor (no AI)" : `${ex.provider} · ${ex.model || "unknown model"}${ex.routed_model ? ` (routed: ${ex.routed_model})` : ""}`);
  if (p.run_url) add("Runner log", el("a", { href: p.run_url, rel: "noopener", text: "GitHub Actions run" }));
  sec.append(dl);
  return sec;
}

function typeInto(node, text) {
  if (reduced) { node.textContent = text; return; }
  const caret = el("span", { class: "caret", "aria-hidden": "true" }, " ");
  const span = el("span");
  node.replaceChildren(span, caret);
  let i = 0;
  const step = Math.max(1, Math.ceil(text.length / 30));
  const t = setInterval(() => {
    i += step;
    span.textContent = text.slice(0, i);
    if (i >= text.length) { clearInterval(t); caret.remove(); }
  }, 18);
}

function stepItem(s, i) {
  const st = s.status || "pending";
  const cmd = el("div", { class: "cmd" });
  if (!typed.has(i)) { typed.add(i); typeInto(cmd, s.command || ""); } else cmd.textContent = s.command || "";
  const facts = [];
  if (s.exit_code != null) facts.push(`exit ${s.exit_code}`);
  if (s.duration_ms != null) facts.push(secs(s.duration_ms));
  if (s.kind === "server") facts.push(s.status === "passed" ? `server answered on ${s.ready_url}` : `server, expected on ${s.ready_url}`);
  if (s.cwd && s.cwd !== ".") facts.push(`in ./${s.cwd}`);
  const main = el("div", { class: "step-main" },
    el("div", { class: "step-title", text: s.title || `Step ${i + 1}` }), cmd,
    facts.length ? el("div", { class: "step-facts", text: facts.join(" · ") }) : null);
  if (s.log_tail) {
    const open = st === "failed" || st === "timed_out";
    main.append(el("details", { class: "log", open: open ? "" : null },
      el("summary", { text: "Log tail" }), el("pre", { class: "log", text: clean(s.log_tail) })));
  }
  if (s.screenshot) main.append(el("figure", { class: "shot" },
    el("img", { src: s.screenshot, alt: `Screenshot of ${s.ready_url || "the local server"} on the clean runner`, loading: "lazy" }),
    el("figcaption", { text: "Local preview on the clean runner (loopback), not a public deployment." })));
  return el("li", {}, el("div", { class: "step-head" },
    el("span", { class: "step-n", text: String(i + 1).padStart(2, "0") }), main,
    el("span", { class: `chip ${st}`, text: CHIP[st] || st })));
}

function render(p) {
  const card = el("div", { class: "card" }, verdict(p));
  if (p.first_failure) {
    const f = p.first_failure;
    card.append(el("section", {}, el("div", { class: "failure" },
      el("h2", { text: `First failure: step ${f.index + 1}` }),
      el("div", { class: "cmd", text: f.command || "" }),
      f.log ? el("pre", { class: "log", text: clean(f.log).split("\n").slice(-12).join("\n") }) : null,
      f.suggestion ? el("p", { class: "suggest" }, el("strong", { text: "Suggestion: " }), f.suggestion) : null)));
  }
  const steps = p.steps || [];
  const sec = el("section", {}, el("h2", { style: "font-size:18px;margin-bottom:8px", text: "Steps from the README" }));
  if (!steps.length) sec.append(el("p", { class: "empty", text: TERMINAL.includes(p.status) ? "No steps were run." : "Reading the README at the exact commit…" }));
  else sec.append(el("ol", { class: "steps" }, steps.map(stepItem)));
  card.append(sec);
  if (TERMINAL.includes(p.status)) {
    const copy = el("button", { class: "ghost", type: "button", text: "Copy share link" });
    copy.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(p.card_url || location.href); copy.textContent = "Link copied"; }
      catch { copy.textContent = "Copy failed: use the address bar"; }
    });
    card.append(el("section", { class: "actions" }, copy, el("span", { class: "empty", text: `Finished ${new Date(p.updated_at).toUTCString()}` })));
  }
  app.replaceChildren(card);
  document.title = `${p.repo?.owner}/${p.repo?.name}: started cold ${p.started_cold || "…"} · ColdStart`;
}

function showError(text) {
  app.replaceChildren(el("div", { class: "card" }, el("section", {}, el("p", { class: "state-msg error", text }),
    el("p", {}, el("a", { href: "/", text: "Start a new run" })))));
}

async function tick(first) {
  try {
    const r = await fetch(first ? `/api/cards/${id}` : `/api/jobs/${id}`, { cache: "no-store" });
    if (r.status === 404) return showError("No run with this id. The link may be mistyped.");
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const p = await r.json();
    failures = 0;
    if (p.state_version !== lastVersion) { lastVersion = p.state_version; render(p); }
    if (TERMINAL.includes(p.status)) return;
  } catch (e) {
    if (++failures >= 5) return showError("Lost contact with ColdStart. Reload the page to try again.");
  }
  const wait = Date.now() - started > 5 * 60 * 1000 ? 5000 : 2000;
  timer = setTimeout(() => tick(false), wait);
}

if (!id) showError("This link has no run id.");
else tick(true);
