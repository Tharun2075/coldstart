// Batch check: form at /batch, live table at /b/{id}. Repository strings via textContent only.
const id = (location.pathname.match(/^\/b\/(b[a-z0-9]{4,40})/) || [])[1];
const TERMINAL = ["passed", "failed", "incomplete", "no_quickstart", "error"];
const started = Date.now();
let failures = 0;

function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") n.className = v; else if (k === "text") n.textContent = v; else n.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null) n.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return n;
}

// ---------- form ----------
function form() {
  document.getElementById("form-view").hidden = false;
  const ta = document.getElementById("repos"), count = document.getElementById("count");
  const msg = document.getElementById("form-msg"), btn = document.getElementById("go");
  const lines = () => ta.value.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  const upd = () => { const n = lines().length; count.textContent = `${n} of 10`; count.className = n > 10 ? "state-msg error" : "empty"; };
  ta.addEventListener("input", upd); upd();
  const say = (t, err) => { msg.textContent = t; msg.className = "form-msg" + (err ? " error" : ""); };
  document.getElementById("batch-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const repos = lines();
    if (!repos.length) return say("Paste at least one repository URL.", true);
    if (repos.length > 10) return say(`At most 10 repositories per batch; you pasted ${repos.length}.`, true);
    const ws = document.getElementById("ws").value, we = document.getElementById("we").value;
    if (!ws || !we || ws >= we) return say("The window start must be before its end.", true);
    btn.disabled = true; say("Checking the repositories and lining up clean machines…");
    try {
      const r = await fetch("/api/batches", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ repos, window_start: `${ws}:00Z`, window_end: `${we}:00Z` }) });
      const b = await r.json().catch(() => ({}));
      if (r.status === 202 && b.batch_id) { location.href = `/b/${b.batch_id}`; return; }
      say(b.error || `Could not start the batch (HTTP ${r.status}).`, true);
      if (b.rejected?.length) msg.append(el("ul", {}, b.rejected.map((x) => el("li", { text: `${x.url}: ${x.error}` }))));
    } catch { say("Network error: could not reach ColdStart. Try again.", true); }
    btn.disabled = false;
  });
}

// Measured throughput from real run times (GET /api/throughput); limits come from the server too.
async function tput() {
  const t = document.getElementById("tput");
  try {
    const m = await (await fetch("/api/throughput")).json();
    const lim = m.limits || {};
    const org = lim.organiser ? ` Organisers with a judge token: up to ${lim.organiser.batch} repos per batch, ${lim.organiser.per_hour} runs per hour.` : "";
    t.textContent = m.runs_per_hour
      ? `Measured: about ${m.runs_per_hour} repositories per hour (${m.parallel} clean machines in parallel, median run ${Math.round(m.median_run_s / 60 * 10) / 10} min over the last ${m.sample} runs).${org}`
      : `No finished runs measured yet.${org}`;
  } catch { t.textContent = "Throughput unavailable right now."; t.className = "state-msg error"; }
}

// ---------- table ----------
const view = document.getElementById("table-view");
const fmt = (iso) => (iso ? new Date(iso).toISOString().replace("T", " ").slice(0, 16) : "?");

function cold(r) {
  if (r.status === "waiting") return el("span", { class: "chip", text: r.ahead ? `waiting (${r.ahead} ahead)` : "waiting" });
  if (r.status === "queued") return el("span", { class: "chip", text: "queued" });
  if (r.status === "running") return el("span", { class: "chip running", text: "running" });
  const OUT = { started: ["passed", "started"], smoke_passed: ["neutral", "CLI smoke check"], security_selftest: ["neutral", "security self-test"], steps_passed: ["neutral", "installed / tests passed"], started_inferred: ["neutral", "started from standard files"], readme_problem: ["failed", "README problem"],
    needs_tool: ["failed", "needs extra tool"], inconclusive_runner: ["neutral", "not decided"], not_verified: ["neutral", "not verified"], no_quickstart: ["neutral", "no run steps found"] };
  const [cls, t] = OUT[r.outcome] || ["neutral", "not decided"];
  return el("span", { class: `chip ${cls}`, text: t });
}

function commits(k) {
  if (!k) return el("span", { class: "empty", text: "–" });
  if (k.state === "all_in_window") return el("span", { class: "ok-t", text: `all ${k.total} in window` });
  if (k.state === "no_commits") return el("span", { class: "empty", text: "none found" });
  const parts = [];
  if (k.before) parts.push(`${k.before} before`);
  if (k.after) parts.push(`${k.after} after`);
  return el("span", { class: "bad-t", text: `${k.inside}/${k.total} in · ${parts.join(", ")}` });
}

function render(b) {
  const c = b.counts;
  const head = el("div", { class: "batch-head" },
    el("h1", { class: "page-h", text: `Batch check: ${c.finished} of ${c.total} finished` }),
    el("p", { class: "lede-s", text: `${c.started ?? c.started_cold} started cold, ${c.started_inferred ?? 0} started from standard files (README gives no run steps), ${c.smoke_passed ?? 0} CLI smoke check passed (not an app start), ${c.failed_cold} did not start cold, ${c.inconclusive_runner ?? 0} not decided (our runner, not counted)${c.waiting ? `, ${c.waiting} waiting for a runner (4 run at a time)` : ""}. Window ${fmt(b.window.start)} → ${fmt(b.window.end)} UTC.` }));
  const table = el("table", { class: "batch" },
    el("thead", {}, el("tr", {}, ["Repository", "Started cold", "Judge action", "First failing step", "Commits in window", "Licence", "Card"].map((h) => el("th", { scope: "col", text: h })))),
    el("tbody", {}, b.rows.map((r) => el("tr", {},
      el("td", { "data-h": "Repository" }, el("a", { href: r.repo_url, rel: "noopener", text: r.repo })),
      el("td", { "data-h": "Started cold" }, cold(r)),
      el("td", { "data-h": "Judge action" }, el("span", { class: r.judge_action ? "" : "empty", text: r.judge_action || (TERMINAL.includes(r.status) ? "–" : "wait for the run") })),
      el("td", { "data-h": "First failing step" }, r.first_failure
        ? el("div", {}, el("code", { text: r.first_failure.command }), r.first_failure.line ? el("div", { class: "err-line", text: r.first_failure.line }) : null)
        : el("span", { class: "empty", text: TERMINAL.includes(r.status) ? (["started", "started_inferred", "smoke_passed", "security_selftest", "steps_passed"].includes(r.outcome) ? "none" : "–") : "…" })),
      el("td", { "data-h": "Commits in window" }, commits(r.commits)),
      el("td", { "data-h": "Licence" }, el("span", { class: r.license ? "ok-t" : r.license === false ? "bad-t" : "empty", text: r.license ? "yes" : r.license === false ? "no" : "–" })),
      el("td", { "data-h": "Card" }, el("a", { href: `/c/${r.job_id}`, text: "Open card" }))))));
  const parts = [head, el("div", { class: "table-wrap" }, table)];
  if (b.rejected?.length) parts.push(el("div", { class: "rejected" }, el("h2", { class: "sub", text: "Not run" }),
    el("ul", {}, b.rejected.map((x) => el("li", {}, el("code", { text: x.url }), ` ${x.error}`)))));
  const copy = el("button", { class: "ghost", type: "button", text: "Copy batch link" });
  copy.addEventListener("click", async () => { try { await navigator.clipboard.writeText(location.href); copy.textContent = "Link copied"; } catch { copy.textContent = "Copy failed: use the address bar"; } });
  parts.push(el("div", { class: "actions" }, copy, el("a", { href: "/batch", text: "Check another list" })));
  view.replaceChildren(...parts);
  document.title = `Batch: ${c.started ?? c.started_cold}/${c.total} started cold · ColdStart`;
}

async function tick() {
  try {
    const r = await fetch(`/api/batches/${id}`, { cache: "no-store" });
    if (r.status === 404) { view.replaceChildren(el("p", { class: "state-msg error", text: "No batch with this id. The link may be mistyped." }), el("a", { href: "/batch", text: "Start a batch" })); return; }
    if (!r.ok) throw new Error(String(r.status));
    const b = await r.json(); failures = 0; render(b);
    if (b.counts.finished === b.counts.total) return;
  } catch {
    if (++failures >= 5) { view.replaceChildren(el("p", { class: "state-msg error", text: "Lost contact with ColdStart. Reload the page to try again." })); return; }
  }
  setTimeout(tick, Date.now() - started > 5 * 60 * 1000 ? 5000 : 3000);
}

if (id) {
  view.hidden = false;
  view.replaceChildren(el("div", { class: "skeleton w50" }), el("div", { class: "skeleton w80" }), el("p", { class: "state-msg", text: "Loading batch…" }));
  tick();
} else { form(); tput(); }
