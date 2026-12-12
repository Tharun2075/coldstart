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
const gMachine = document.getElementById("g-machine");
let gRows = [];
let gFilter = "all";

function node(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

/** One honest category per run: a fault of our runner is never put on the repo. */
const BY_OUTCOME = { started: "yes", smoke_passed: "smoke", security_selftest: "sec", steps_passed: "steps", started_inferred: "inf", readme_problem: "readme", needs_tool: "tool", inconclusive_runner: "runner", not_verified: "unv", no_quickstart: "noqs" };
function category(r) { return BY_OUTCOME[r.outcome] || "runner"; }
// Red only for a README fault or a missing tool; "not decided" is grey and never counted against the repo.
const CHIP = { yes: ["passed", "starts cold"], smoke: ["neutral", "CLI smoke check"], sec: ["neutral", "security self-test"], steps: ["neutral", "installed / tests passed"], inf: ["neutral", "started from standard files"], readme: ["failed", "README problem"],
  tool: ["failed", "needs extra tool"], runner: ["neutral", "not decided"], unv: ["neutral", "not verified"], noqs: ["neutral", "no quickstart"] };
function verdictChip(r) { const [cls, t] = CHIP[category(r)]; return node("span", `chip ${cls}`, t); }
/** Proof line; a CLI proof's command is repository text, so it is shown as code, not prose. */
function proofNode(r) {
  const p = node("p", "g-reason");
  const m = r.proof.kind === "cli" ? /^(install \+ )?(.*) exited 0$/.exec(r.proof.text) : null;
  if (m) p.append(m[1] ? "Install + " : "", node("code", null, m[2]), " exited 0");
  else p.append(r.proof.text.replace(/^./, (x) => x.toUpperCase()));
  p.append(`${r.proof.label ? ` (${r.proof.label})` : ""}.`);
  return p;
}
function reasonText(r) {
  const c = category(r), ff = r.first_failure;
  if (c === "noqs") return r.verdict_reason ? `${r.verdict_reason}.` : "The README has no runnable quickstart, so nothing was run.";
  if (c === "unv") return `Not verified: ${r.verdict_reason || "startup not verified"}.`;
  if (c === "runner") return `Not decided: ${r.verdict_reason || "our runner could not finish"}.`;
  if (ff && ff.reason) return ff.reason.replace(/^./, (x) => x.toUpperCase()) + ".";
  return "A README step failed.";
}

function commitsText(c) {
  if (!c || c.state === "no_commits") return null;
  if (c.state === "all_in_window") return `all ${c.total} commits in window`;
  // Gallery repos are third-party demos, so an out-of-window count is never a disqualification.
  return `${c.inside} of ${c.total} commits in window · third-party demo repo, not a HackOdisha submission`;
}

function renderGallery() {
  gList.replaceChildren();
  const rows = gRows.filter((r) => gFilter === "all" || (category(r) === gFilter || (gFilter === "runner" && category(r) === "unv") || (gFilter === "steps" && category(r) === "smoke") || (gFilter === "yes" && category(r) === "inf")));
  if (!rows.length) {
    gList.append(node("p", "empty", gRows.length ? "No runs match this filter." : "No finished runs yet. Run a repo above and it can join the gallery."));
    return;
  }
  for (const r of rows) {
    const a = node("article", "g-item");
    const head = node("div", "g-top");
    const open = node("a", "g-repo");
    open.href = `/c/${encodeURIComponent(r.job_id)}`;
    open.append(node("code", null, r.repo)); // repository names are code, not page copy
    head.append(open, verdictChip(r));
    a.append(head, r.proof ? proofNode(r) : node("p", "g-reason", reasonText(r)));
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
    // Source evidence: the exact commit that was run, on GitHub (opens without ColdStart).
    if (r.repo_url && /^https:\/\/github\.com\//.test(r.repo_url) && /^[0-9a-f]{40}$/.test(r.sha || "")) {
      const src = node("div", "step-facts g-src");
      const link = node("a", null, `${r.repo_url.replace(/^https:\/\//, "")} @ ${r.sha.slice(0, 7)}`);
      link.href = `${r.repo_url}/tree/${r.sha}`;
      link.rel = "noopener";
      link.title = `commit ${r.sha}`;
      src.append("Ran commit ", link);
      a.append(src);
    }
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
    gCount.textContent = gRows.length ? `${c.started ?? c.started_cold} of ${c.total} started cold (HTTP probe) · ${c.started_inferred ?? 0} started from standard files (README gives no run steps; counted apart) · ${c.smoke_passed ?? 0} CLI/library smoke check passed (not an app start) · ${c.steps_passed ?? 0} installed / tests passed (nothing to start) · ${c.readme_problem} README problem · ${c.needs_tool ?? 0} need an extra tool · ${(c.inconclusive_runner ?? c.runner_problem) + (c.not_verified ?? 0)} not decided or not verified (not counted against the repo) · ${c.no_quickstart ?? 0} no quickstart.${c.answered_by_prune != null ? ` README steps read by Prune in ${c.answered_by_prune} of ${c.total} runs.` : ""}` : "";
    const m = gRows.map((r) => r.machine).find(Boolean);
    if (m) gMachine.textContent = `Machine for every run: ${m}. Nothing project-specific is preinstalled.`;
    renderGallery();
  } catch {
    gList.replaceChildren(node("p", "state-msg error", "Could not load the gallery right now. The sample cards above still work."));
  }
})();
