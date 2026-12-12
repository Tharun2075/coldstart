// Live status + evidence card. Every repository-derived string goes through textContent.
const app = document.getElementById("app");
const id = (location.pathname.match(/^\/(?:c|run)\/([a-z0-9-]{4,40})/) || [])[1];
const TERMINAL = ["passed", "failed", "incomplete", "no_quickstart", "error"];
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
const typed = new Set(); // step indexes whose command already typed in
const started = Date.now();
let timer = null, lastVersion = -1, failures = 0;

// P18: same value as JOB_BUDGET_MS in runner/execute.mjs (test/p18-budget.test.mjs checks it).
const RUN_BUDGET_TEXT = "16 minutes for all README steps together; a run cut off by it is not decided, never red";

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
  waiting: "Waiting for a free runner. ColdStart runs 4 repositories at a time.",
  queued: "Queued: waiting for a clean GitHub Actions machine…",
  running: "Running the README on the clean machine…",
};
const CHIP = { pending: "waiting", running: "running", passed: "passed", failed: "failed", timed_out: "timed out", not_run: "not run", interrupted: "interrupted" };
// ANSI colour codes from tool output are noise in a log tail.
const clean = (s) => String(s || "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
const secs = (ms) => (ms == null ? "" : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);

// One outcome per card (CONTRACT.md "outcome"). Only readme_problem and needs_tool are red.
const OUTCOME = {
  started: { cls: "yes", lead: "Started cold: ", word: "yes" },
  smoke_passed: { cls: "steps", lead: "", word: "CLI smoke check passed" },
  security_selftest: { cls: "steps", lead: "", word: "Security self-test passed" },
  steps_passed: { cls: "steps", lead: "", word: "Installed / tests passed" },
  readme_problem: { cls: "no", lead: "", word: "Did not start cold" },
  needs_tool: { cls: "no", lead: "", word: "Did not start cold" },
  inconclusive_runner: { cls: "unknown", lead: "", word: "Not decided" },
  not_verified: { cls: "unknown", lead: "", word: "Not verified" },
  no_quickstart: { cls: "unknown", lead: "", word: "No run steps found" },
  started_inferred: { cls: "steps", lead: "", word: "Started from standard files" },
};
const titleWord = (p) => (OUTCOME[p.outcome] ? `${OUTCOME[p.outcome].lead}${OUTCOME[p.outcome].word}` : "running");

function verdictLine(p) {
  if (p.proof) return el("p", { class: "proof-line" }, el("strong", { text: p.proof.text }), p.proof.label ? ` · ${p.proof.label}` : "");
  if (p.outcome === "inconclusive_runner") return el("p", { class: "proof-line", text: `Not decided: ${p.verdict_reason || "our runner could not finish"}. This is not counted against the repository.` });
  if (p.outcome === "not_verified") return el("p", { class: "proof-line", text: `Not verified: ${p.verdict_reason || "startup not verified"}. This is not counted against the repository.` });
  if (p.outcome === "readme_problem" || p.outcome === "needs_tool") return el("p", { class: "proof-line", text: p.verdict_reason || "" });
  return null;
}

function verdict(p) {
  const o = OUTCOME[p.outcome] || { cls: "pending", lead: "Started cold: ", word: "…" };
  const h = el("h1", {}, o.lead, el("span", { class: "word", text: o.word }));
  const sec = el("section", {}, el("div", { class: `verdict ${o.cls}` }, h), verdictLine(p));
  if (!TERMINAL.includes(p.status)) sec.append(el("p", { class: "status-line" }, el("span", { class: "pulse", "aria-hidden": "true" }), p.status === "waiting" && p.ahead ? `Waiting for a free runner: ${p.ahead} job${p.ahead === 1 ? "" : "s"} ahead. ColdStart runs 4 at a time.` : STATUS_TEXT[p.status] || p.status));
  if (p.inferred) sec.append(el("p", { class: "status-line", text: p.inferred.note }));
  if (p.inferred && p.outcome === "no_quickstart" && p.verdict_reason && p.verdict_reason !== p.error) sec.append(el("p", { class: "state-msg", text: p.verdict_reason }));
  else if (p.status === "no_quickstart" && !p.inferred) sec.append(el("p", { class: "status-line", text: "Our reader found no run steps in the README (not proof that it has none), so nothing was run." }));
  if (p.error && p.status !== "passed") sec.append(el("p", { class: "state-msg", text: p.error }));
  if (p.judge_action) sec.append(el("p", { class: "status-line" }, el("strong", { text: "Judge action: " }), p.judge_action));
  if (p.needs_review) sec.append(el("p", { class: "state-msg error", text: "Another run of this commit finished at the same time; this card is flagged for a human check." }));

  const dl = el("dl", { class: "meta" });
  const add = (k, v) => { if (v) dl.append(el("dt", { text: k }), el("dd", {}, v)); };
  const repo = p.repo || {};
  add("Repository", el("a", { href: repo.url, rel: "noopener", text: `${repo.owner}/${repo.name}` }));
  if (repo.sha) add("Commit", el("a", { href: `${repo.url}/tree/${repo.sha}`, rel: "noopener", text: repo.sha }));
  const ex = p.extraction;
  if (ex && ex.provider) add("Steps extracted by", providerLine(ex));
  // Same commit + same README -> same plan: say when the saved plan was first made.
  if (ex && ex.plan_reused_at) add("Plan", `plan reused from ${String(ex.plan_reused_at).slice(0, 10)} (same commit, same README)`);
  if (p.machine) add("Machine", p.machine);
  add("Run budget", RUN_BUDGET_TEXT);
  if (ex && ex.provider === "prune") add("Prune receipt", pruneReceipt(ex));
  if (p.run_url) add("Runner log", el("a", { href: p.run_url, rel: "noopener", text: "GitHub Actions run" }));
  sec.append(dl);
  return sec;
}

const BLAME_LABEL = { readme: "README problem", prerequisite: "Needs an extra tool", environment: "Not decided (our runner)" };
const PROVIDER_NAME = { prune: "Prune", featherless: "Featherless AI", claude: "Claude" };
/** "Steps extracted by <provider> (<model>)"; Prune adds its routed model and receipt. */
function providerLine(ex) {
  if (ex.provider === "rule-based extractor") return "rule-based extractor (no AI model answered)";
  let t = `${PROVIDER_NAME[ex.provider] || ex.provider} (${ex.model || "unknown model"})`;
  if (ex.provider === "prune") {
    t += " via Prune gateway";
    if (ex.routed_model) t += `, routed_model ${ex.routed_model}`;
    if (ex.receipt_signature) t += `, receipt signature: ${String(ex.receipt_signature).slice(0, 12)}…`;
  }
  return t;
}

/** Prune receipt: what the gateway returned for this extraction (text only). */
function pruneReceipt(ex) {
  const parts = [`provider ${ex.gateway_provider || "unknown"}`, `model ${ex.routed_model || ex.model || "unknown"}`,
    `cache_hit ${ex.cache_hit === true ? "yes" : ex.cache_hit === false ? "no" : "not reported"}`];
  if (ex.receipt_signature) parts.push(`receipt_signature ${String(ex.receipt_signature).slice(0, 16)}…`);
  if (Number.isFinite(ex.latency_ms)) parts.push(`latency ${ex.latency_ms} ms`);
  return parts.join(" · ");
}

const usd = (x) => (Number.isFinite(x) ? `$${x === 0 ? "0" : x < 0.001 ? x.toFixed(6) : x.toFixed(4)}` : "not reported");
const hitText = (h) => (h === true ? "cache hit" : h === false ? "cache miss" : "cache not reported");
const COVERAGE_WORD = { complete: "complete: the plan is a fair test of the README",
  incomplete: "incomplete: a failure here is not blamed on the README",
  skipped: "coverage check skipped" };

/** Prune panel: the draft call and the coverage call, as Prune reported them (text only, no claim we verified receipts). */
function prunePanel(p) {
  const ex = p.extraction || {}, cov = p.coverage;
  if (ex.provider !== "prune" && !cov) return null;
  const dl = el("dl", { class: "meta" });
  const add = (k, v) => { if (v) dl.append(el("dt", { text: k }), el("dd", {}, v)); };
  if (ex.provider === "prune") {
    add("Draft", [ex.routed_model || ex.model || "unknown model", Number.isFinite(ex.latency_ms) ? secs(ex.latency_ms) : null,
      hitText(ex.cache_hit)].filter(Boolean).join(" · "));
    add("Draft cost", `${Number.isFinite(ex.cost_usd) ? `${usd(ex.cost_usd)} reported by Prune` : "not reported by Prune"}${Number.isFinite(ex.cost_without_prune_usd) ? ` (without Prune: ${usd(ex.cost_without_prune_usd)})` : ""}`);
    add("Receipt", ex.receipt_signature ? "receipt header present (not verified by ColdStart)" : "no receipt header returned");
  } else add("Draft", `${PROVIDER_NAME[ex.provider] || ex.provider || "no provider"}: Prune did not answer`);
  if (cov) {
    // The incomplete label must match the verdict: a passing run keeps its evidence; our known-fault fixtures keep their README verdict.
    const pass = ["started", "started_inferred", "smoke_passed", "steps_passed", "security_selftest"].includes(p.outcome);
    const text = cov.verdict === "incomplete" && pass ? "incomplete: noted only, the run passed on its own evidence"
      : cov.verdict === "incomplete" && (p.outcome === "readme_problem" || p.outcome === "needs_tool") ? "incomplete: noted only, this is our own known-fault fixture"
      : COVERAGE_WORD[cov.verdict] || cov.verdict;
    const word = el("span", { class: `cov ${cov.verdict}`, text });
    add("Coverage", word);
    if (cov.verdict !== "skipped") {
      add("Coverage call", [cov.prompt_version ? `prompt ${cov.prompt_version}` : null, Number.isFinite(cov.latency_ms) ? secs(cov.latency_ms) : null,
        hitText(cov.cache_hit), `cost ${usd(cov.cost_usd)}`].filter(Boolean).join(" · "));
      add("Coverage receipt", cov.receipt_present ? "receipt header present (not verified by ColdStart)" : "no receipt header returned");
    }
  }
  const reasons = cov && Array.isArray(cov.reasons) && cov.reasons.length
    ? el("ul", { class: "cov-reasons" }, cov.reasons.map((r) => el("li", { text: r }))) : null;
  const total = [ex.provider === "prune" ? ex.cost_usd : null, cov ? cov.cost_usd : null].filter(Number.isFinite);
  const foot = el("p", { class: "proof-line" }, total.length ? `This run's reported Prune cost: ${usd(total.reduce((a, b) => a + b, 0))}. ` : "",
    "How we measured Prune: ", el("a", { href: "/prune", text: "benchmark and limits" }), ".");
  return el("section", { class: "prune-panel" }, el("h2", { class: "sub", text: "Prune" }), dl, reasons, foot);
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
  if (s.kind === "server") facts.push(s.status === "passed" ? (s.http_status ? `server answered HTTP ${s.http_status} at ${s.ready_url_hit || s.ready_url}` : `server answered on ${s.ready_url}`) : s.http_status ? `server answered HTTP ${s.http_status} at ${s.ready_url_hit || s.ready_url}` : `server, expected on ${s.ready_url}`);
  if (s.kind === "materialize" && s.file) {
    const f = s.file, where = `README lines ${f.lines[0]}–${f.lines[1]} (sha256 ${f.sha256.slice(0, 12)})`;
    facts.push(s.status === "passed" ? `wrote ${f.path} from ${where}` : `${s.status === "failed" ? "could not write" : "will write"} ${f.path} from ${where}`);
    facts.push("copied byte-for-byte from the README, not written by a model");
  }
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

const fmt = (iso) => (iso ? new Date(iso).toISOString().replace("T", " ").slice(0, 16) + " UTC" : "?");

/** Commits-in-window text from the trusted extract job's counts. */
function commitsBadge(k) {
  if (!k) return { cls: "unknown", text: "Commits in window: not checked" };
  if (k.state === "no_commits") return { cls: "unknown", text: "Commits in window: no commits found" };
  if (k.state === "all_in_window") return { cls: "ok", text: `Commits in window: all ${k.total} in window` };
  const parts = [];
  if (k.before) parts.push(`${k.before} commit${k.before === 1 ? "" : "s"} before window`);
  if (k.after) parts.push(`${k.after} after`);
  return { cls: "bad", text: `Commits in window: ${k.inside} of ${k.total} · ${parts.join(" · ")}` };
}

function checksSection(p) {
  const c = p.checks;
  const sec = el("section", { class: "checks", "aria-label": "Hackathon checks" },
    el("h2", { class: "sub", text: "Hackathon checks" }));
  if (!c) {
    sec.append(el("p", { class: "empty", text: TERMINAL.includes(p.status) ? "Hackathon checks were not recorded for this run." : "Reading the commit history (no code runs for this)…" }));
    return sec;
  }
  const b = commitsBadge(c.commits);
  const yn = (v) => (v === true ? "yes" : v === false ? "no" : "not checked");
  const row = el("div", { class: "badges" },
    el("span", { class: `badge ${b.cls}`, text: b.text }),
    el("span", { class: `badge ${c.license?.found ? "ok" : c.license ? "bad" : "unknown"}`, text: `LICENSE found: ${yn(c.license?.found)}${c.license?.file ? ` (${c.license.file})` : ""}` }),
    el("span", { class: `badge ${c.quickstart ? "ok" : "unknown"}`, text: `README run steps: ${c.quickstart ? "found" : c.quickstart === false ? "no README" : "not found"}` }));
  sec.append(row);
  const w = c.window || p.window;
  const k = c.commits;
  const facts = [];
  if (w) facts.push(`Window ${fmt(w.start)} → ${fmt(w.end)}`);
  if (k?.first_at) facts.push(`first commit ${fmt(k.first_at)}, last ${fmt(k.last_at)} (committer dates, default branch)`);
  if (facts.length) sec.append(el("p", { class: "step-facts", text: facts.join(" · ") }));
  return sec;
}

// Judge brief (CONTRACT.md "judge_brief"): facts from repo files and our run log, each with its source.
// Text only (textContent via el), never HTML: every string here comes from an untrusted repository.
function briefSection(p) {
  const b = p.judge_brief;
  if (!b) return null;
  const sec = el("section", { class: "checks", "aria-label": "Judge brief" }, el("h2", { class: "sub", text: "Judge brief" }));
  const parts = [["needs", "Needs"], ["tried", "What we tried"], ["code", "Code facts"], ["run", "To run it yourself:"]];
  for (const [key, label] of parts) {
    const items = Array.isArray(b[key]) ? b[key].filter((i) => i && i.text && i.source) : [];
    if (!items.length) continue;
    sec.append(el("p", { class: "step-facts", text: label }));
    const ul = el("ul");
    for (const i of items) {
      ul.append(key === "run"
        ? el("li", {}, el("div", { class: "cmd", text: String(i.text) }), el("span", { class: "step-facts", text: `(source: ${i.source})` }))
        : el("li", { text: `${i.text} (source: ${i.source})` }));
    }
    sec.append(ul);
  }
  return sec;
}

function render(p) {
  const card = el("div", { class: "card" }, verdict(p), prunePanel(p), checksSection(p), briefSection(p));
  if (p.first_failure) {
    const f = p.first_failure;
    // Colour and label come from the outcome: red only for a README fault or a missing tool.
    const fault = p.outcome === "readme_problem" || p.outcome === "needs_tool";
    const shown = (f.blame === "readme" && p.outcome !== "readme_problem") || (f.blame === "prerequisite" && p.outcome !== "needs_tool") ? null : f.blame;
    card.append(el("section", {}, el("div", { class: `failure ${fault ? "" : "undecided"}` },
      el("h2", { text: `First failure: step ${f.index + 1}` }),
      el("div", { class: "cmd", text: f.command || "" }),
      f.log ? el("pre", { class: "log", text: clean(f.log).split("\n").slice(-12).join("\n") }) : null,
      shown ? el("p", { class: `blame ${BLAME_LABEL[shown] ? shown : ""}` }, el("strong", { text: `${BLAME_LABEL[shown] || "Fault"}: ` }), f.reason || "") : null,
      !fault && shown !== "environment" ? el("p", { class: "blame-sub", text: "Not verified: this is not counted against the repository." }) : null,
      shown === "environment" ? el("p", { class: "blame-sub", text: "ColdStart could not decide this one; it is not counted against the repository." }) : null,
      f.evidence && f.evidence.length ? el("blockquote", { class: "evidence", "aria-label": "README lines" },
        el("p", { class: "blame-sub", text: "From the README at this commit:" }),
        f.evidence.map((l) => el("div", { class: "cmd", text: `line ${l.n}: ${l.text}` }))) : null,
      f.evidence_note ? el("p", { class: "blame-sub", text: f.evidence_note }) : null,
      f.suggestion && p.outcome === "readme_problem" ? el("p", { class: "suggest" }, el("strong", { text: "Suggestion: " }), f.suggestion) : null,
      f.blame_note ? el("p", { class: "blame-sub", text: `${f.blame_note} (a hint only; the fault above comes from fixed rules).` }) : null)));
  }
  const steps = p.steps || [];
  const sec = el("section", {}, el("h2", { class: "steps-head", text: "Steps from the README" }));
  if (!steps.length) sec.append(el("p", { class: "empty", text: TERMINAL.includes(p.status) ? "No steps were run." : "Reading the README at the exact commit…" }));
  else sec.append(el("ol", { class: "steps" }, steps.map(stepItem)));
  card.append(sec);
  const man = manifestSection(p);
  if (man) card.append(man);
  if (TERMINAL.includes(p.status)) {
    const copy = el("button", { class: "ghost", type: "button", text: "Copy share link" });
    copy.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(location.href); copy.textContent = "Link copied"; }
      catch { copy.textContent = "Copy failed: use the address bar"; }
    });
    const proofBtn = p.status === "error" ? null : el("button", { class: "ghost", type: "button", "aria-expanded": "false", text: "Proof of work (Fueler)" });
    const actions = el("section", { class: "actions" }, copy, proofBtn, el("span", { class: "empty", text: `Finished ${new Date(p.updated_at).toUTCString()}` }));
    card.append(actions);
    if (proofBtn) proofBtn.addEventListener("click", () => toggleProof(card, proofBtn, p));
  }
  app.replaceChildren(card);
  document.title = `${p.repo?.owner}/${p.repo?.name}: ${titleWord(p)} · ColdStart`;
}

const dur = (n) => (n >= 60000 ? `${Math.floor(n / 60000)} min ${Math.round((n % 60000) / 1000)} s` : `${(n / 1000).toFixed(1)} s`);
/** W3 run manifest: only the fields the run recorded (the API leaves out any it does not have). */
function manifestSection(p) {
  const m = p.manifest;
  if (!m) return null;
  const dl = el("dl", { class: "meta" });
  const add = (k, v) => { if (v) dl.append(el("dt", { text: k }), el("dd", {}, v)); };
  if (m.commit_sha) add("Commit SHA", el("code", { text: m.commit_sha }));
  if (m.readme_sha256) add("README sha256", el("code", { text: `${m.readme_sha256}…` }));
  if (m.tools) add("Tool versions", m.tools);
  const t = m.timing || {};
  const tp = [];
  if (t.queue_ms != null) tp.push(`queue ${dur(t.queue_ms)} (waiting for a free runner)`);
  if (t.start_ms != null) tp.push(`start ${dur(t.start_ms)} (machine start, README read, step plan)`);
  if (t.exec_ms != null) tp.push(`exec ${dur(t.exec_ms)} (README steps, measured on the runner)`);
  if (t.total_ms != null) tp.push(`total ${dur(t.total_ms)}`);
  if (tp.length) add("Time", tp.join(" · "));
  if (m.probe) add("Probe", `${m.probe.result}${m.probe.at ? ` at ${m.probe.at}` : ""}`);
  if (!dl.children.length) return null;
  return el("section", { class: "manifest", "aria-label": "Run manifest" }, el("h2", { class: "sub", text: "Run manifest" }), dl);
}

/** Fueler proof-of-work block: copyable markdown + JSON link. Honest: it never posts anywhere. */
async function toggleProof(card, btn, p) {
  const open = card.querySelector("section.proof-of-work");
  if (open) { open.remove(); btn.setAttribute("aria-expanded", "false"); return; }
  btn.setAttribute("aria-expanded", "true");
  const sec = el("section", { class: "proof-of-work" }, el("h2", { class: "sub", text: "Proof of work for Fueler" }),
    el("p", { class: "empty", text: "Loading…" }));
  card.append(sec);
  const jsonUrl = `/api/cards/${encodeURIComponent(p.job_id)}/fueler.json`;
  try {
    const r = await fetch(jsonUrl);
    const f = await r.json();
    if (!r.ok) throw new Error(f.error || `HTTP ${r.status}`);
    const ta = el("textarea", { class: "pow", readonly: "readonly", rows: "8", "aria-label": "Proof of work text" });
    ta.value = f.markdown;
    const cp = el("button", { class: "ghost", type: "button", text: "Copy text" });
    cp.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(f.markdown); cp.textContent = "Copied"; }
      catch { ta.select(); cp.textContent = "Select and copy by hand"; }
    });
    sec.replaceChildren(el("h2", { class: "sub", text: "Proof of work for Fueler" }), ta,
      el("div", { class: "actions" }, cp,
        el("a", { href: jsonUrl, rel: "noopener", text: "JSON" }),
        el("a", { href: "https://fueler.io", rel: "noopener", target: "_blank", text: "Add it to your Fueler profile" })),
      el("p", { class: "empty", text: f.note }));
  } catch (e) {
    sec.replaceChildren(el("p", { class: "state-msg error", text: `Could not build the proof of work: ${e.message}` }));
  }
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
