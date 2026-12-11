// /prune proof page: renders the benchmark tables from the static copy /assets/prune-eval.json (textContent only).
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (k === "text") n.textContent = v; else n.setAttribute(k, v);
  for (const c of kids.flat()) if (c != null) n.append(typeof c === "string" ? document.createTextNode(c) : c);
  return n;
};
const NAME = { rules: "Rules only", prune_one_pass: "Prune one-pass", prune_coverage: "Prune draft + coverage (v1, in use)",
  prune_coverage_v2: "Prune draft + coverage (v2, not used)" };
const ms = (x, n) => (x == null ? "n/a" : `${x} ms${n != null ? ` (n=${n})` : ""}`);
const usd = (x) => (x == null ? "n/a" : `$${Number(x).toFixed(6)}`);

function table(set, arms, opts = {}) {
  const head = ["Arm", "Exact plans", "Required-step recall", "Correct abstentions", "False README-blame risk", "Over-abstentions",
    "p50 latency, cache miss", "p50 latency, cache hit", "Reported cost"];
  const rows = arms.filter((a) => set.arms[a]).map((a) => {
    const s = set.arms[a], rules = a === "rules";
    const cost = rules ? "$0 (no call)" : s.cost_with_prune_usd_incl_draft != null ? `${usd(s.cost_with_prune_usd)} (+ draft ${usd(s.cost_with_prune_usd_incl_draft)})` : usd(s.cost_with_prune_usd);
    return el("tr", a === opts.best ? { class: "best" } : {}, el("td", { text: NAME[a] }),
      ...[`${s.exact_plans}/${s.scored}`, `${s.required_step_recall}% (${s.recall_counts})`, s.correct_abstentions, s.false_readme_blame_risk,
        s.over_abstentions, rules ? `${ms(s.p50_ms_all_calls)} (local)` : ms(s.p50_ms_miss, s.cache_misses),
        rules ? "n/a" : ms(s.p50_ms_hit, s.cache_hits), cost].map((t) => el("td", { text: String(t) })));
  });
  return el("div", { class: "table-scroll" }, el("table", { class: "bench" },
    el("thead", {}, el("tr", {}, head.map((h) => el("th", { scope: "col", text: h })))), el("tbody", {}, rows)));
}

function spend(d) {
  const lines = [];
  for (const [label, set] of [["24 READMEs", d.main], ["v1 vs v2 rerun", d.rerun], ["8 held-out", d.holdout]]) {
    if (!set) continue;
    for (const [a, s] of Object.entries(set.arms)) if (a !== "rules")
      lines.push(el("tr", {}, el("td", { text: `${label}: ${NAME[a]}` }), el("td", { text: String(s.calls) }),
        el("td", { text: usd(s.cost_with_prune_usd) }), el("td", { text: usd(s.cost_without_prune_usd) })));
  }
  lines.push(el("tr", { class: "best" }, el("td", { text: "Total over every benchmark call" }), el("td", { text: "" }),
    el("td", { text: usd(d.total_reported_cost_usd) }), el("td", { text: "" })));
  return el("div", { class: "table-scroll" }, el("table", { class: "bench" },
    el("thead", {}, el("tr", {}, ["Calls", "Count", "Reported cost with Prune", "Reported cost without Prune"].map((h) => el("th", { scope: "col", text: h })))),
    el("tbody", {}, lines)));
}

async function main() {
  const at = (id) => document.getElementById(id);
  try {
    const r = await fetch("/assets/prune-eval.json", { cache: "no-cache" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const d = await r.json();
    at("t-main").replaceChildren(table(d.main, ["rules", "prune_one_pass", "prune_coverage"], { best: "prune_coverage" }));
    if (d.rerun) at("t-rerun").replaceChildren(table(d.rerun, ["prune_coverage", "prune_coverage_v2"]));
    if (d.holdout) at("t-holdout").replaceChildren(table(d.holdout, ["rules", "prune_one_pass", "prune_coverage", "prune_coverage_v2"], { best: "prune_coverage" }));
    at("t-spend").replaceChildren(spend(d));
    at("runs").textContent = d.generated_from_runs.join(", ");
  } catch (e) {
    for (const id of ["t-main", "t-rerun", "t-holdout", "t-spend"])
      at(id).replaceChildren(el("p", { class: "placeholder", text: `Could not load /assets/prune-eval.json (${e.message}). The same numbers are in eval/RESULTS.md on GitHub.` }));
  }
}
main();
