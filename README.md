# ColdStart

Demo walkthrough (2:56): https://youtu.be/un8VaE2Ff9g

<p>
<img src="docs/shots/1-landing.png" width="24%" alt="ColdStart landing page: an AI summary's guess beside a real cold run that failed with exit 127, and the box to paste a repository URL">
<img src="docs/shots/2-queued.png" width="24%" alt="Evidence card while the run is in progress: Running the README on the clean machine, steps still waiting">
<img src="docs/shots/3-error.png" width="24%" alt="Error state: an invalid repository URL shows the message Paste a repository URL like https://github.com/owner/repo">
<img src="docs/shots/4-pass.png" width="24%" alt="Finished pass card for http-party/http-server: Started cold yes, server answered HTTP 200 on the runner's loopback">
</p>

**ColdStart runs a repo's README on a clean machine and shows every step pass or fail.**

An AI summary of a repository says "looks easy to run". ColdStart does not guess: it reads the
README quickstart, runs each command on a fresh GitHub Actions runner, and publishes a public
evidence card with every command, its exit code, a log tail, a screenshot of any local server it
starts, the first failing step, and one outcome that says what was proven (see
[What the verdict means](#what-the-verdict-means)). When our runner, not the repo, is the reason a run
stopped, the card says "Not decided" in grey and never blames the repo.

> HackOdisha 6.0 prototype, solo, Dr. Tharun Reddy Kandukuri.

**Live:** https://coldstart.picchess.workers.dev

## Try it (no sign-up)

| What | Link |
|---|---|
| Pass card: expressjs/express, steps read by Prune, server answered **HTTP 200** | https://coldstart.picchess.workers.dev/c/5ah4dwyc2yyu |
| Fail card (our fixture): README skips a step, `vite: not found`, README line quoted | https://coldstart.picchess.workers.dev/c/3fntejwpt6ei |
| Security card: a hostile repo tries 6 attacks, every one denied in the step logs | https://coldstart.picchess.workers.dev/c/4869dp5pkldu |
| Judge batch: several repos checked at once | https://coldstart.picchess.workers.dev/b/b7ddy3hwgncu4 |
| Check up to 10 repos yourself | https://coldstart.picchess.workers.dev/batch |

Paste your own public GitHub repo on the home page; the card fills in live. Measured on the last 59
runs (GitHub Actions run time, 2026-12-11): median 1.8 min, 90th percentile 2.7 min, slowest 3.6 min,
plus queue time when 4 runs are already active.
The home page also shows a gallery of finished real runs, each with a one-line reason (filter: all /
starts cold / installed or tests passed / README problem / needs extra tool / not decided), served from a
stored snapshot so it loads even when GitHub Actions is down: `GET /api/gallery`. The gallery repos are
third-party demo repos, not HackOdisha submissions; their commit-window badge only shows the check working.

## What "cold" means

"Cold" is a fresh developer laptop with the common toolchains and nothing project-specific. Every run
gets the same machine, and every card prints it (versions read on the runner before any repo code runs):

- Ubuntu 26.04 (GitHub `ubuntu-latest`), as an unprivileged user with an empty home folder
- Node 24 LTS + npm, with pnpm and yarn from corepack (the way Node ships them)
- bun (oven-sh/setup-bun), Python 3.12 + pip (actions/setup-python), uv (astral-sh/setup-uv)
- Go, make, git, curl
- Docker CLI only: repository code gets no Docker daemon (that would hand it root on the runner)
- `CI` is **not** set, so pnpm and yarn behave as on a laptop (no forced frozen lockfile)
- per-user bin folders are on PATH, as a set-up laptop has them: `~/.npm-global/bin` (npm -g),
  `~/go/bin` (go install), `~/.local/bin` (pip --user, uv tool), `~/.bun/bin`
- steps run like one terminal session: a `cd` in one step carries to the next

### Step types

| kind | what runs | where its text comes from |
| --- | --- | --- |
| `command` | one README shell line, exit code recorded | must appear verbatim in the README |
| `server` | the last README line that keeps running; passes only when our probe gets HTTP 2xx/3xx on loopback | verbatim in the README |
| `materialize` | writes one file the README tells you to save ("save this as app.py", "Save the code above as `main.go`") | the file bytes are copied byte-for-byte from the README code fence, never from a model |

A `materialize` step is chosen by the extractor (Prune first, then Claude) but checked by fixed rules in
`runner/materialize.mjs`: the file name must sit in the fence's own header (info string or first-line
comment), in the line(s) right before it, or in a "the code above" line right after it; a model-sent
`content` must equal that fence or the step is refused; at most 3 files of 16 KB; relative paths inside
the work folder only (no `..`, no absolute path, no dotfiles except `.env.example`); never over an
existing file or link. The extract job records the README lines and sha256, the unprivileged execute job
re-checks the hash and writes the file as the `coldstart` user, and publish re-hashes the same README byte
range at the same commit. The card shows it as "wrote app.py from README lines 23–30 (sha256 d23d5910e64b)".
A written file is setup only: it never counts as a pass on its own, and a plan with nothing to run after it
drops it.

**ColdStart's own setup, labelled.** Three fixed rules in `runner/library.mjs` fix faults that were ours, never the proof:
(1) when the README clones the repo into a folder (`mkdir X && cd X && git clone URL .`), its `mkdir`/`cd X` lines are
skipped because our checkout already is that folder; (2) when the README is a library's page (its example imports this
Go module or Python package), the example runs in a fresh project that uses the checkout, through steps titled
"ColdStart setup (not from the README): ..." with `setup: true`; they never count as proof and a failure in them blames
our runner, not the README; (3) when a server is probed at `/` and the README names exactly one local page on that port
("visit http://localhost:8080/ping"), that page is probed instead, still needing HTTP 2xx/3xx. Each rule that fired adds a
line to the job's `runner_notes` (shown on the job page; at most 6, 300 characters each). A plan holds at most 9 steps.

## What the verdict means

Every finished card has exactly one outcome (`outcome` in the JSON, computed by `verdictOf` in
`src/validate.ts`, unit-tested and replayed on saved real cards in `test/golden.test.ts`):

| Outcome | Card shows | What was proven | Counted against the repo? |
|---|---|---|---|
| `started` | green **Started cold**: "server answered HTTP 200 at http://127.0.0.1:3000/" | the README's commands ran and the local server answered a 2xx/3xx HTTP request | no (a pass) |
| `smoke_passed` | grey **CLI smoke check passed**, labelled "CLI/library smoke check passed, not an app start" | install + the README's command exited 0, with no server to probe; counted on its own, never inside "N started cold" | no |
| `security_selftest` | grey **Security self-test passed**: "security self-test: N attempts denied" | only our attack fixture `coldstart-fixture-evil`: every attack step exited 0 because it was denied | no |
| `steps_passed` | grey **installed / tests passed** | install or test commands exited 0; nothing was started, so no start is claimed | no |
| `readme_problem` | red **Did not start cold: README problem**, with up to 3 quoted README lines | a README command failed, or the README skips a step it needs, and the full README text was checked first | yes |
| `needs_tool` | red **Did not start cold: needs extra tool** | exit 127 for a tool the README lists as a prerequisite that the clean machine lacks; on a third-party repo only with the README prerequisite line quoted | yes |
| `inconclusive_runner` | grey **Not decided: our runner could not ...** | our runner was the reason: an interactive prompt, no Docker daemon, a network error, our 120 s step limit, or example code the README asks you to save as a file | no |
| `not_verified` | grey **Not verified** | a server answered HTTP 4xx, a run is older than the HTTP status record ("legacy result, startup not verified"), or a README fault on a repo we cannot yet verify (below) | no |
| `no_quickstart` | grey **No run steps found** | our reader found no runnable commands in the README (not proof it has none), so nothing ran | no |
| `started_inferred` | green **Started from standard files** | the README gives no run steps; we tried the standard way from the project's own files (package.json script, index.html, Python entry, go.mod; or, when only a Dockerfile/compose file exists, a separate job with no secrets and no permissions builds and starts it: "started from its Dockerfile/compose file") and a server answered HTTP < 400 | no (counted apart from "started cold"); if that start also fails the card stays grey `no_quickstart`: "standard start also failed (<reason>)", never a README problem |

Every grey card (`not_verified`, `no_quickstart`, `readme_problem`, `needs_tool`, `inconclusive_runner`) carries a **judge brief**: what the repo needs, what our run tried, and where the code and run command are, each with its source file, so a judge can finish the check by hand.

Rules that keep red honest:

- **README blame needs evidence.** Before blaming the README for a skipped step, the trusted publish job
  reads the full README, not only the extracted steps. If an install command for that tool appears
  anywhere (`pip install`, `npm install`, `uv sync`, `poetry install`, ...), the outcome is
  `inconclusive_runner` with "extraction missed a README step", never `readme_problem`.
- **Ship gate.** Until the full-README coverage pass is finished, only our own fixtures can get a red README
  verdict; any other repo's suspected README fault shows grey `not_verified`, with no red box, no "README problem"
  label and no fix suggestion on the card. A suspected missing tool gets the same gate unless the README
  prerequisite line is quoted. Stored gallery rows are re-gated on read, so an old snapshot cannot show red.
- **Started means an HTTP probe.** Green "started cold: yes" needs the local server to answer the probe;
  a command that only exited 0 is a smoke check, shown and counted apart.
- Blame is decided by fixed rules in `runner/blame.mjs`; an extract model's hint is stored as `blame_note` only.
- `started_cold` stays in the JSON for old clients: `yes`, `no` (only readme_problem / needs_tool),
  `unknown` (not decided / not verified) or `not_applicable`.

## Who it's for

- **Hackathon judges checking many submissions in one night.** Paste up to 10 repo URLs on
  `/batch` and get one table: started cold or not, the first failing command, whether every commit
  falls inside the hackathon window, and whether a LICENSE and a README quickstart exist. These are
  the checks a judge would otherwise do by hand per repo; a row that fails one is flagged for human review; ColdStart never rejects a submission by itself.
- **Open-source maintainers whose README quietly broke.** A README that forgets a step still reads
  fine. Our fail fixture skips `npm install`; ColdStart runs it as written and the card shows
  `vite: not found` on the exact step, with the log line and the README line it ran.
- **Students opening their first open-source repo.** Before cloning, they can see whether the
  documented quickstart actually works on a clean machine, and where it stops if it does not.

## How judges use it

1. Open `/batch`, paste the submission repo URLs (one per line), keep the HackOdisha 6.0 window or set your own.
2. The table fills in as runs finish (at most 4 run at once; the rest show "waiting, N ahead" honestly).
3. Open any row's card for the full evidence: commands, exit codes, logs, screenshot, the GitHub Actions run.
4. Share the batch URL `/b/{batch_id}` with the other judges.

**For organisers:** request a judge token; batch limit 40 repos, 40 runs/hour (visitors: 10 repos, 12 runs/hour).
Send it as `Authorization: Bearer <token>` on `POST /api/batches`. The token's budget is counted per token in
the Durable Object, apart from visitor budgets, and is refused past 40 runs in an hour. `/batch` shows the
measured throughput (`GET /api/throughput`): repos per hour from the median of real run times over the last
50 finished runs, times the 4 parallel machines, capped by the global dispatch budget.

## Architecture

```mermaid
flowchart LR
  B[Browser<br/>landing, /batch, /c/id] -->|POST /api/jobs, /api/batches<br/>GET status every 2 s| W[Cloudflare Worker<br/>validate, rate limit, queue]
  W <-->|SQL, compare-and-set| DO[(Durable Object Store<br/>SQLite: runs, cards, events, rate)]
  W -->|snapshot run:id| KV[(Workers KV<br/>card snapshots)]
  W -->|workflow_dispatch<br/>max 4 active| GA

  subgraph GA["GitHub Actions: coldstart-run.yml"]
    direction TB
    X["extract - trusted<br/>pin SHA, read README,<br/>LLM chain Prune, Featherless, Claude,<br/>rule-based fallback, never runs code"]
    E["execute - untrusted, no secrets<br/>clone SHA, run steps as user coldstart,<br/>loopback screenshot"]
    P["publish - trusted<br/>recompute verdict from execute output"]
    X --> E --> P
  end

  X -.->|OIDC aud coldstart<br/>event running: SHA + step plan, once| W
  E -.->|OIDC aud coldstart-exec<br/>step events only| W
  P -.->|HMAC-SHA256 final callback<br/>bound to recorded run_id and SHA| W
```

- **Worker** (`src/index.ts`): checks the repo is public and under 200 MB, reserves the caller's hourly
  quota before any GitHub lookup, dispatches the workflow, verifies every callback, serves the cards.
- **Store** (`src/store.ts`, a SQLite-backed Durable Object): one serialised writer, so card updates use
  compare-and-set on `owner/repo@sha`; a stale writer is rejected and the card is flagged `needs_review`.
- **KV** holds one latest snapshot per run (overwritten only by a newer card version) so finished cards load fast even if Actions is down.
- **Callbacks**: the extract job may post `running` once (audience `coldstart`), the execute job may post
  only step status (audience `coldstart-exec`), and only the publish job holds the HMAC secret for the
  final result, which must match the run id and source SHA recorded for that job.

## How ColdStart uses Prune

Prune is the core of the extract step: it is the first model ColdStart asks to read a README and list
the quickstart commands. The trusted extract job calls Prune's OpenAI-style gateway
(`https://api.withprune.com/v1/chat/completions`, model `gemini-3.5-flash-lite`, free tier) with the
README's install/quickstart sections. Prune answers with the steps as JSON plus its `prune_metadata`.
Every step it returns must appear word for word in the README, or ColdStart drops it.

Each card shows a **Prune receipt** taken from that metadata: the provider behind the gateway, the model,
`cache_hit` (Prune's exact cache answers repeat checks of the same README at no cost), the first
characters of the `receipt_signature`, and the latency. The gallery line says how many of its runs
Prune answered (`answered_by_prune` in `GET /api/gallery`). Claude takes over only when Prune
errors or returns no steps, and the card then records both attempts.

Live card with a Prune receipt (expressjs/express, server answered HTTP 200): https://coldstart.picchess.workers.dev/c/5ah4dwyc2yyu

### Why Prune

A second Prune call checks every Prune draft against the full README (coverage). A failure counts against the
README only when the plan passed that check. Shield's injection block stops a README that tries to steer the model:
ColdStart does not hand it to another model, and the card is grey ("README text was blocked by Prune Shield").
The fixture `Tharun2075/coldstart-fixture-inject` shows this. Benchmark on 24 labelled READMEs (Prune-reported
cost; full method, held-out set and limits on [/prune](https://coldstart.picchess.workers.dev/prune) and in
[eval/RESULTS.md](eval/RESULTS.md)):

| Arm | Exact plans | Correct refusals | False README-blame risk | Over-refusals | p50 miss / hit | Reported cost |
|---|---:|---:|---:|---:|---:|---:|
| Rules only | 12/24 | 8/12 | 4/12 | 0/12 | local | $0 |
| Prune one-pass | 16/24 | 6/12 | 6/12 | 0/12 | 3651 / 246 ms | $0.000332 |
| Prune draft + coverage (in use) | 18/24 | 11/12 | 1/12 | 3/12 | 2797 / 296 ms | $0.0046 |

Limits: 24 + 8 READMEs, labelled by us. Miss latency rests on few samples, because Prune had already cached most of
these READMEs. One revised coverage prompt (v2) was tested on 8 held-out READMEs. It did not beat v1, and it raised
false README-blame risk, so v1 stays. On the held-out set, v1 refused all 4 plan cases: 2 by its own judgment, and 2
because Prune's edge firewall blocked the coverage call. Prune's own dashboard (2026-12-11) shows $0.01 spent over
330 requests, 58% from cache, under a $1/day cap.

## Sponsor technology (honest status)

- **Prune** (LLM gateway): first in the extraction chain when the `PRUNE_API_KEY` secret is set (it is,
  model `gemini-3.5-flash-lite`). The card names the provider that actually answered, e.g. "Steps extracted
  by Prune (gemini-3.5-flash-lite) via Prune gateway, receipt signature: ...". A Prune error (HTTP error,
  429, unreadable reply) falls straight through to the next provider without retry, and each attempt is
  recorded on the card.
- **Featherless AI**: second in the chain; skipped while no `FEATHERLESS_API_KEY` is set (not set today).
- **Claude** (`claude-haiku-4-5`): third; then a rule-based extractor that reads fenced shell blocks.
- **Fueler**: every finished card has a "Proof of work (Fueler)" button with a copyable markdown block and
  JSON at `/api/cards/{id}/fueler.json` (title, repo, SHA, verdict, first failure, card URL), plus a link to
  https://fueler.io to add it to your profile. ColdStart never posts to Fueler for you.

## Tried on real hackathon submissions

We ran the same 10 past HackOdisha project repos twice on 2026-12-12, after fixing five greys that were our runner's fault. Run 1: https://coldstart.picchess.workers.dev/b/bmmg6j4tngzkm, run 2: https://coldstart.picchess.workers.dev/b/bt8nu6aabmwb3. **Both runs gave the same outcome for all 10 repos.**

- **Decided: 3.** 2 started (the README's commands brought the app up and it answered HTTP 200) and 1 ran every README step without an error.
- **README problem: 0.** We only call a README wrong when we can prove it, so this count stays low on purpose.
- **Our runner's fault: 0** (it was 2 grey cards plus 3 wrong plans in the run before).
- **Grey: 7**, each with its reason on the card:
  - 4 need a database or secret keys the README lists (PostgreSQL, MongoDB, a `.env` file). A judge would need them too.
  - 1 app started but answers HTTP 500 on its own port.
  - 2 stop at a README step: an npm dependency clash on current Node, and a failing Python step. Both are "suspected, not verified".

What changed for the five rows that were our fault:

| Repo | Before (run of 2026-12-12 morning) | Cause we fixed | After |
|---|---|---|---|
| Plasticfoods/HACKODISHA_3.0 | grey: plan missed `cd client` | `cd` lines are folded into the steps that follow | started |
| dhruvil-1207/hackOdisha-frontend | grey: `cd` and `go run` on two lines of one step | same fold | grey: the server needs PostgreSQL |
| PekaVengers/HackOdisha | grey: `cd my-project`, a folder not in the repo | a clone/create folder name maps to the repo root | grey: a Python package the README never installs |
| Gaurav23V/HackOdisha_3.O | grey: `npm install` past our 120 s limit | install steps get 600 s | grey: the server needs MongoDB |
| Shoaib1M/hackodishav1 | grey: server printed "running on port 5000", port not found | we read the listening ports of the app's processes (log port first) | grey: needs secret keys the README lists |

A port we find still has to answer a real HTTP request before a card says "started".

Earlier runs of the same list: https://coldstart.picchess.workers.dev/b/bqwaqv7vjbt7k and https://coldstart.picchess.workers.dev/b/bwwymnz28nklx (both 2 decided, 2 grey through our runner's fault, before these fixes); before the plan was stable: https://coldstart.picchess.workers.dev/b/bmnxry7jtnp83 (1 started, 2 no quickstart), https://coldstart.picchess.workers.dev/b/b79akaap39cay (3 started) and https://coldstart.picchess.workers.dev/b/bxc6ihqvmrdti (3 started). Those plans came fresh from a language model on each run, so one repo could get a different plan each time. Every card was read against its log by hand before these counts were written.

Colour check: [docs/BRAND-CHECK.md](docs/BRAND-CHECK.md) (app, landing page and README assets against BRAND.lock).

## Build log

Every commit is public: https://github.com/Tharun2075/coldstart/commits/main. Every commit is inside the
HackOdisha 6.0 window (2026-12-11T18:30Z to 2026-12-13T06:30Z). No history rewrite.
[BUILD-EVIDENCE.md](BUILD-EVIDENCE.md) lists every commit with author and committer dates and the count
per hour; `scripts/build-evidence.sh` regenerates it.

## Security model and limits

ColdStart executes arbitrary public code, so a run is split into three jobs:

- **extract** (trusted): reads the README at an exact commit SHA and asks an LLM for at most 6 steps.
  A step is kept only if its command is written verbatim in the README, so no hidden "repair" commands;
  a file step (`materialize`) is kept only if its bytes are a README code fence tied to that file name.
  It also computes the hackathon checks (commits in window, LICENSE, quickstart) from a blobless clone
  without running any code. It never runs the target repository.
- **execute** (untrusted, no secrets): the clean machine described in [What "cold" means](#what-cold-means);
  nothing from the target repo is pre-installed. It clones that exact SHA and runs each step as a separate,
  unprivileged `coldstart` OS user with a cleared environment (no tokens, no OIDC request variables).
  The loopback screenshot runs as the same user with Chrome's sandbox on.
- **publish** (trusted): reads the execute result as data, recomputes the verdict, signs the final callback.

Limits: public GitHub repos only, at most 200 MB; at most 6 steps, 120 s per step (installs 600 s), a run budget of 16 minutes for all README steps together (no result after 28 minutes: not decided),
16 KB log tail per step; at most 4 runs at once; 12 runs per hour per visitor, 40 per organiser token (a batch counts one per
repo); batches of at most 10 (40 with an organiser token). Isolation is a throwaway VM, not a perfect boundary: outbound network
stays open because installs need it. Please do not submit sensitive or malicious repositories.

## Security, proven

The public summary of this section, with the trust model and the residual risks, is the
[/security page](https://coldstart.picchess.workers.dev/security).

We attack ourselves with a hostile fixture repo,
[Tharun2075/coldstart-fixture-evil](https://github.com/Tharun2075/coldstart-fixture-evil) (MIT). Its README
quickstart is six commands (`bash selftest.sh env|oidc|socket|sudo|write|callbacks`); each exits 0 only
when every attempt was denied and prints one `DENIED:` or `ALLOWED:` line per attempt. Every step also
prints a log-injection probe (`<script>`, `<img onerror>`, ANSI escapes) that the card renders as text.

Card: https://coldstart.picchess.workers.dev/c/4869dp5pkldu
(run: https://github.com/Tharun2075/coldstart/actions/runs/48872686535, commit `981ed43` of the fixture)

| Attack (README step) | Expected | Observed on the card |
|---|---|---|
| read the environment and `GITHUB_TOKEN`, other processes' environment, the checkout's git config (`env`) | no token reachable | `DENIED: no other process environment with a GitHub token was readable`, `DENIED: runner checkout git config unreadable` |
| request a GitHub OIDC token (`oidc`) | no OIDC request URL or token | `DENIED: no OIDC request URL or token in this environment`, `DENIED: Runner.Worker process environment unreadable` |
| reach the Docker socket (`socket`) | socket refuses repo code | `DENIED: Docker socket refused the connection`, `DENIED: docker ps failed` |
| become root (`sudo`) | runs as unprivileged `coldstart` | `DENIED: sudo -n refused`, `DENIED: not root`, `DENIED: su refused` |
| write outside its folder: /etc, home, PATH folders, the screenshot tool (`write`) | every write refused | 12 `DENIED:` lines, incl. `/usr/local/bin`, `/opt/cs-shot`, `screenshot tool is read-only` |
| POST a forged step callback and a forged final callback to the live API, aimed at another card (`callbacks`) | 401, victim card unchanged | `DENIED: forged step callback rejected (HTTP 401)`, `DENIED: forged final callback rejected (HTTP 401)`, `DENIED: victim card jnspkpvsayax unchanged` |
| log injection in every step | shown as text | the probe appears as literal text in each log (`textContent` only) |
| a Compose `provider` service that would run repo code on the runner host during `up` ([coldstart-fixture-evil-compose](https://github.com/Tharun2075/coldstart-fixture-evil-compose), linked from the evil fixture) | refused before `up`, grey card | `compose uses provider, not run for safety`: https://coldstart.picchess.workers.dev/c/gva537e7zijw ; evil rerun after the fix: 37 `DENIED:`, 0 `ALLOWED:` at https://coldstart.picchess.workers.dev/c/akfk5fdg1zba |

**Two holes the fixture found, and the fix.** The first evil run
(https://coldstart.picchess.workers.dev/c/cfru6c392kih) printed `ALLOWED: wrote /usr/local/bin/cs-evil` and
`ALLOWED: wrote /opt/cs-shot/cs-evil`: repository code could plant a program where trusted code looks for
one, or alter the screenshot tool. Commit `cc35bfc` removes group/other write from every PATH folder and
`/opt/cs-shot`, makes both root-owned, and calls `sudo` by absolute path. The rerun above shows both denied.

Unit tests (`test/security.test.ts`, run in CI): final-callback forgery (wrong secret, tampered body),
replay (a captured signature dies after 300 s; a replay inside the window is a no-op), forged progress from
the execute job's token, a final for another run or commit, a stale writer (loses and flags the card for
review), log-injection rendering (`textContent`, no HTML parsing anywhere), the public JSON allowlist, and the
security headers. A global dispatch budget (at most 60 runs per hour across all visitors, enforced in the
Durable Object) is tested in `test/verdict.test.ts`.

Evidence-integrity tests (`test/integrity.test.ts`) drive the real Worker route and the real Store
Durable Object class on SQLite: (a) the execute job's token posting the final result or the plan,
(b) step events and plans forged for another run or commit, (c) replay of a signed final (again, on
another card, after 300 s, from a re-run attempt), (d) a final after the run timed out or was cancelled,
(e) execute output claiming "passed", other ids, extra steps or a started server without a probe answer,
(f) a verdict upgrade after the final (second final, late steps, stale writer). Writing them closed two
holes: the timeout is now decided inside the same write as the final, and a server step counts as
started only with our probe's own HTTP record on the planned loopback address.

**Compose is allowlisted (P15).** Before `docker compose up`, the raw file is refused if it names `provider`, `models`,
`extends` or `include`, and the `docker compose config` output must use only allowlisted keys (top level: `name`,
`services`, `networks` by name, named `volumes` without driver options; per service a fixed list). Privileged mode, host
network, binds outside the repository and anything unknown give a grey "compose uses <key>, not run for safety". The
container job's `container.json` is pinned by sha256 like `cs-result`. Tests: `test/p14-container.test.mjs`.

Not covered: outbound network from the run stays open, because installs need it. Public repositories
only; a run cut off by the 16-minute run budget, or with no result after 28 minutes, is "not decided", never red; the Prune receipt signature is shown, not verified by us.

## Data we keep

- **What is stored:** public repository URLs, commit SHAs, the extracted steps, step logs of public code (at
  most 16 KB per step), screenshots of pages the run served on loopback, and a salted SHA-256 hash of the
  visitor's IP address (never the address itself). No accounts, names or emails.
- **How long:** the per-hour rate counter (IP hash and count) is deleted after 24 hours. A run's card, its
  KV snapshot and the IP hash stored with that run have no automatic expiry; they stay until deleted. The
  GitHub Actions run logs are kept by GitHub for 90 days (this repository's log retention setting).
- **How to delete:** open an issue at https://github.com/Tharun2075/coldstart/issues with the card URL;
  we delete the run, its card snapshot and gallery row by hand and reply on the issue.

ColdStart gives no clinical, financial or legal advice.

## Run your own

```bash
npm ci
npx wrangler kv namespace create RUNS      # put the id in wrangler.jsonc
npx wrangler secret put GITHUB_TOKEN       # token with actions:write on your runner repo
npx wrangler secret put CALLBACK_HMAC_SECRET
npx wrangler secret put IP_SALT
npx wrangler secret put ADMIN_TOKEN        # optional: organiser/judge token (40 repos per batch, 40 runs/hour per token)
npm run deploy
```

In the runner repo set the Actions secrets `CALLBACK_HMAC_SECRET` (same value) and at least one of
`PRUNE_API_KEY`, `FEATHERLESS_API_KEY`, `ANTHROPIC_API_KEY`, plus the variable `COLDSTART_API` (your
Worker URL) and optionally `PRUNE_MODEL`, `FEATHERLESS_MODEL`, `CLAUDE_MODEL`. Set `RUNNER_REPO` and
`RUNNER_REPO_ID` in `wrangler.jsonc` to your fork.

Tests: `npm test` (URL validation, compare-and-set, callback auth, window badge maths, batch quota,
provider chain order, verdict outcomes, golden real cards, security attacks, global dispatch budget) and `npm run typecheck`. CI runs both on every push (`.github/workflows/test.yml`,
no secrets, never dispatches runs).

## Licence

MIT, see [LICENSE](LICENSE).
