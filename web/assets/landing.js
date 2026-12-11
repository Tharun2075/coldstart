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
