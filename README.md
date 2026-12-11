# ColdStart

**A summary says it works. ColdStart shows it running.**

Paste a public GitHub repo URL. ColdStart reads the README quickstart, runs each step on a
fresh GitHub Actions runner, and publishes a public evidence card: every command, its exit
code, a log tail, a local screenshot of any server it starts, and one verdict —
*started cold: yes / no / incomplete*.

> HackOdisha 6.0 prototype, built 2026-12-12/13 by Dr. Tharun Reddy Kandukuri (solo).

## Try it

Live: https://coldstart.picchess.workers.dev

- Known-good Vite fixture, started cold **yes**: https://coldstart.picchess.workers.dev/c/39jgutd2awol
- Broken fixture (README forgets `npm install`), started cold **no**: https://coldstart.picchess.workers.dev/c/jnspkpvsayax

## How it works

1. `POST /api/jobs` (Cloudflare Worker) checks the repo is public and dispatches `.github/workflows/coldstart-run.yml`.
2. **extract** pins the default branch to one commit SHA, reads the README and turns the quickstart into at most 6 steps
   (provider chain: PRUNE, Featherless, Claude, then a rule-based extractor; the card names the one that answered).
3. **execute** runs the steps on the clean runner and streams step status to the Worker.
4. **publish** sends one signed final result; the Worker stores the card and serves it at `/c/{job_id}`.

## Run your own

```bash
npm install
npx wrangler kv namespace create RUNS      # put the id in wrangler.jsonc
npx wrangler secret put GITHUB_TOKEN       # token with actions:write on your runner repo
npx wrangler secret put CALLBACK_HMAC_SECRET
npx wrangler secret put IP_SALT
npm run deploy
```

In the runner repo set the Actions secrets `CALLBACK_HMAC_SECRET` (same value) and at least one of
`ANTHROPIC_API_KEY`, `PRUNE_API_KEY`, `FEATHERLESS_API_KEY`, plus the variable `COLDSTART_API` (your Worker URL).
Tests: `npm test` (callback validation) and `npm run typecheck`.

## Status

Work in progress during the HackOdisha 6.0 build window. Known gaps: the dispatch token is a broad token
(to be replaced by a fine-grained token limited to this repo), no captcha yet, one fixed concurrency cap.

## Security model (prototype)

ColdStart executes arbitrary public code, so the run is split into three GitHub Actions jobs:

- **extract** (trusted): reads the README at an exact commit SHA and asks an LLM for at most 6 steps.
  A step is kept only if its command is written verbatim in the README, so no hidden "repair" commands.
  This job never clones or runs the target repository.
- **execute** (untrusted, no secrets): clones that exact SHA and runs each step as a separate,
  unprivileged `coldstart` OS user with a cleared environment (no tokens, no OIDC request variables),
  120 s per step, 10 min per job, 16 KB log tail. The loopback screenshot is taken by a separate
  process that also runs as `coldstart` with a cleared environment and Chrome's sandbox on.
- **publish** (trusted): reads the execute result as data, recomputes the verdict and sends one
  HMAC-signed final callback.

Callbacks: live progress uses GitHub OIDC tokens with two audiences: `coldstart` (extract job: may
record the SHA and step plan, once) and `coldstart-exec` (execute job: step status/exit/log only).
The final result needs the HMAC secret that only the publish job holds, and must match the run id
and SHA recorded for the job. This is isolation on a throwaway VM, not a perfect security boundary:
outbound network stays open because installs need it. Please do not submit sensitive or malicious repositories.

## Licence

MIT — see [LICENSE](LICENSE).
