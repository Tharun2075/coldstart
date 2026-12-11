# ColdStart

**ColdStart runs a repo's README on a clean machine and shows every step pass or fail.**

An AI summary of a repository says "looks easy to run". ColdStart does not guess: it reads the
README quickstart, runs each command on a fresh GitHub Actions runner, and publishes a public
evidence card with every command, its exit code, a log tail, a screenshot of any local server it
starts, the first failing step, and one verdict: *started cold: yes / no / incomplete*.

> HackOdisha 6.0 prototype, solo, Dr. Tharun Reddy Kandukuri.

**Live:** https://coldstart.picchess.workers.dev

## Try it (no sign-up)

| What | Link |
|---|---|
| Pass card: Vite fixture, started cold **yes** | https://coldstart.picchess.workers.dev/c/39jgutd2awol |
| Fail card: README skips `npm install`, so `vite: not found`, started cold **no** | https://coldstart.picchess.workers.dev/c/jnspkpvsayax |
| Judge batch: several repos checked at once | https://coldstart.picchess.workers.dev/b/b7ddy3hwgncu4 |
| Check up to 10 repos yourself | https://coldstart.picchess.workers.dev/batch |

Paste your own public GitHub repo on the home page; the card fills in live, usually in 2 to 4 minutes.
The home page also shows a gallery of finished real runs, each with a one-line reason (filter: all /
starts cold / README problem / needs extra tool / runner problem), served from a stored snapshot so it
loads even when GitHub Actions is down: `GET /api/gallery`.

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

## Who is at fault when a step fails

Each failing card says who is at fault, decided by fixed rules in `runner/blame.mjs` (unit-tested):

| Card says | Rule |
|---|---|
| **README problem** | a README command failed, or the README skips a step it needs (e.g. `flask run` with no install, `vite` missing because `npm install` was skipped) |
| **Needs extra tool** | exit 127 for a tool that the README lists under prerequisites/requirements and that is not on the machine above |
| **Runner problem (ours)** | network or registry errors, our 120 s step limit, a baseline tool missing, no Docker daemon, or a library's "use me" step run inside the library itself |

A runner problem is never counted against the repository. The extract model may add a hint (`blame_note`),
but the rules decide.

## Who it's for

- **Hackathon judges checking many submissions in one night.** Paste up to 10 repo URLs on
  `/batch` and get one table: started cold or not, the first failing command, whether every commit
  falls inside the hackathon window, and whether a LICENSE and a README quickstart exist. These are
  the checks hackathon rules auto-fail on, and today a judge does them by hand per repo.
- **Open-source maintainers whose README quietly broke.** A README that forgets a step still reads
  fine. Our fail fixture skips `npm install`; ColdStart runs it as written and the card shows
  `vite: not found` on the exact step, with the log line.
- **Students opening their first open-source repo.** Before cloning, they can see whether the
  documented quickstart actually works on a clean machine, and where it stops if it does not.

## How judges use it

1. Open `/batch`, paste the submission repo URLs (one per line), keep the HackOdisha 6.0 window or set your own.
2. The table fills in as runs finish (at most 4 run at once; the rest show "waiting, N ahead" honestly).
3. Open any row's card for the full evidence: commands, exit codes, logs, screenshot, the GitHub Actions run.
4. Share the batch URL `/b/{batch_id}` with the other judges.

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

Live card with a Prune receipt (stevedylandev/bhvr): https://coldstart.picchess.workers.dev/c/mfg4ceww1wf2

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

## Build log

Every commit is public: https://github.com/Tharun2075/coldstart/commits/main. Every commit is inside the
HackOdisha 6.0 window (2026-12-11T18:30Z to 2026-12-13T06:30Z). No history rewrite.
[BUILD-EVIDENCE.md](BUILD-EVIDENCE.md) lists every commit with author and committer dates and the count
per hour; `scripts/build-evidence.sh` regenerates it.

## Security model and limits

ColdStart executes arbitrary public code, so a run is split into three jobs:

- **extract** (trusted): reads the README at an exact commit SHA and asks an LLM for at most 6 steps.
  A step is kept only if its command is written verbatim in the README, so no hidden "repair" commands.
  It also computes the hackathon checks (commits in window, LICENSE, quickstart) from a blobless clone
  without running any code. It never runs the target repository.
- **execute** (untrusted, no secrets): the clean machine described in [What "cold" means](#what-cold-means);
  nothing from the target repo is pre-installed. It clones that exact SHA and runs each step as a separate,
  unprivileged `coldstart` OS user with a cleared environment (no tokens, no OIDC request variables).
  The loopback screenshot runs as the same user with Chrome's sandbox on.
- **publish** (trusted): reads the execute result as data, recomputes the verdict, signs the final callback.

Limits: public GitHub repos only, at most 200 MB; at most 6 steps, 120 s per step, an 8-minute execute budget (12-minute whole-run timer),
16 KB log tail per step; at most 4 runs at once; 12 runs per hour per visitor (a batch counts one per
repo); batches of at most 10. Isolation is a throwaway VM, not a perfect boundary: outbound network
stays open because installs need it. Please do not submit sensitive or malicious repositories.

## Data statement

ColdStart stores only public repository URLs, commit SHAs, the extracted steps and run logs of public
code, and screenshots of pages the run served on loopback. It stores no accounts and no personal data;
the per-hour limit uses a salted SHA-256 hash of the IP address, never the address itself. Nothing here
processes personal data in the sense of India's Digital Personal Data Protection Act 2023.

Not applicable: ColdStart gives no clinical, financial or legal advice, so those sector rules do not apply.

## Run your own

```bash
npm ci
npx wrangler kv namespace create RUNS      # put the id in wrangler.jsonc
npx wrangler secret put GITHUB_TOKEN       # token with actions:write on your runner repo
npx wrangler secret put CALLBACK_HMAC_SECRET
npx wrangler secret put IP_SALT
npx wrangler secret put ADMIN_TOKEN        # optional: lets the gallery seeder skip the per-visitor limit
npm run deploy
```

In the runner repo set the Actions secrets `CALLBACK_HMAC_SECRET` (same value) and at least one of
`PRUNE_API_KEY`, `FEATHERLESS_API_KEY`, `ANTHROPIC_API_KEY`, plus the variable `COLDSTART_API` (your
Worker URL) and optionally `PRUNE_MODEL`, `FEATHERLESS_MODEL`, `CLAUDE_MODEL`. Set `RUNNER_REPO` and
`RUNNER_REPO_ID` in `wrangler.jsonc` to your fork.

Tests: `npm test` (URL validation, compare-and-set, callback auth, window badge maths, batch quota,
provider chain order) and `npm run typecheck`. CI runs both on every push (`.github/workflows/test.yml`,
no secrets, never dispatches runs).

## Licence

MIT, see [LICENSE](LICENSE).
