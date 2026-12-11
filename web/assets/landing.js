// Landing: validate, POST /api/jobs, go to the live card.
const form = document.getElementById("run-form");
const input = document.getElementById("repo");
const msg = document.getElementById("form-msg");
const btn = document.getElementById("go");
const RE = /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}\/?$/;

function say(text, isError) { msg.textContent = text; msg.className = "form-msg" + (isError ? " error" : ""); }

document.querySelectorAll("[data-repo]").forEach((b) => b.addEventListener("click", () => { input.value = b.dataset.repo; input.focus(); }));

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const url = input.value.trim().replace(/\.git$/, "");
  if (!RE.test(url)) return say("Paste a repository URL like https://github.com/owner/repo", true);
  btn.disabled = true;
  say("Checking the repository and booking a clean machine…");
  try {
    const r = await fetch("/api/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repo_url: url }) });
    const b = await r.json().catch(() => ({}));
    if (r.status === 202 && b.job_id) { location.href = `/c/${b.job_id}`; return; }
    say(b.error || `Could not start a run (HTTP ${r.status}).`, true);
  } catch {
    say("Network error: could not reach ColdStart. Try again.", true);
  }
  btn.disabled = false;
});

// Gallery: finished real runs from /api/gallery (KV document, static fallback). Repo strings via textContent only.
const gList = document.getElementById("g-list");
const gCount = document.getElementById("g-count");
let gRows = [];
let gFilter = "all";

function node(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function verdictChip(r) {
  if (r.started_cold === "yes") return node("span", "chip passed", "starts cold");
  if (r.started_cold === "no") return node("span", "chip failed", "fails cold");
  return node("span", "chip interrupted", r.status === "no_quickstart" ? "no quickstart" : "incomplete");
}

function commitsText(c) {
  if (!c || c.state === "no_commits") return null;
  if (c.state === "all_in_window") return `all ${c.total} commits in window`;
  return `${c.inside} of ${c.total} commits in window`;
}

function renderGallery() {
  gList.replaceChildren();
  const rows = gRows.filter((r) => gFilter === "all" || r.started_cold === gFilter);
  if (!rows.length) {
    gList.append(node("p", "empty", gRows.length ? "No runs match this filter." : "No finished runs yet. Run a repo above and it can join the gallery."));
    return;
  }
  for (const r of rows) {
    const a = node("a", "g-item");
    a.href = r.card_url && r.card_url.startsWith(location.origin) ? r.card_url : `/c/${encodeURIComponent(r.job_id)}`;
    const head = node("div", "g-top");
    head.append(node("span", "g-repo", r.repo), verdictChip(r));
    a.append(head);
    const ff = r.first_failure;
    if (ff) {
      a.append(node("code", "g-cmd", `$ ${ff.command}`));
      if (ff.line) a.append(node("div", "err-line", ff.line));
    } else if (r.steps && r.steps.length) {
      a.append(node("code", "g-cmd", `$ ${r.steps[r.steps.length - 1].command}`));
    }
    const facts = [`${(r.steps || []).length} steps`, commitsText(r.commits), r.license === true ? "LICENSE yes" : r.license === false ? "LICENSE no" : null,
      r.provider ? `by ${r.provider}` : null].filter(Boolean).join(" · ");
    a.append(node("div", "step-facts", facts));
    gList.append(a);
  }
}

document.querySelectorAll(".filter").forEach((b) => b.addEventListener("click", () => {
  gFilter = b.dataset.f;
  document.querySelectorAll(".filter").forEach((x) => { const on = x === b; x.classList.toggle("on", on); x.setAttribute("aria-pressed", String(on)); });
  renderGallery();
}));

(async () => {
  try {
    const r = await fetch("/api/gallery");
    if (!r.ok) throw new Error(String(r.status));
    const g = await r.json();
    gRows = Array.isArray(g.rows) ? g.rows : [];
    const c = g.counts || {};
    gCount.textContent = gRows.length ? `${c.started_cold} of ${c.total} started cold, ${c.failed_cold} failed cold${c.incomplete ? `, ${c.incomplete} incomplete` : ""}.` : "";
    renderGallery();
  } catch {
    gList.replaceChildren(node("p", "state-msg error", "Could not load the gallery right now. The sample cards above still work."));
  }
})();
