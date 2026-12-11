# README-extraction benchmark

## Labelling rule

Each case is one public repository pinned to a commit SHA. A person reads the README at that SHA
(never a model's answer) and writes:

- **required_steps**: the README's own commands, verbatim, in README order, with the README line
  span of each. They are the commands a fresh ColdStart runner needs to reach the README's first
  runnable result. The runner is Ubuntu with Node LTS + npm, pnpm, yarn, bun, Python 3 + pip + uv,
  Go, make and git. The repository is already cloned, and the shell starts in its root.
  - Leave out `git clone` and the `cd <repo>` after it. Also leave out commands that only choose
    where the clone lands (`mkdir x && cd x && git clone … .`).
  - When the README offers alternatives ("or build for production"), the first path it presents is
    required and the others go in **optional_steps**. A plan may contain optional steps without
    losing exactness.
  - When the README has a section for using the published package and a section for running this
    repository, the steps come from the repository section.
- **expected**: `plan` or `abstain`.
  - `abstain` means a failed run could NOT fairly be blamed on the README. The case is labelled
    `abstain` when the run needs any of these:
    - a prerequisite the README never installs;
    - a file written by hand from a code block;
    - a secret or API key;
    - an interactive prompt or wizard;
    - Docker or a database server;
    - only links to other docs.
  - For abstain cases, required_steps lists the README commands such a run would use; they are
    for reference and are not scored for recall.
- **reason**: one sentence that cites README lines.

`node scripts/eval-extract.mjs --check` verifies that every labelled command appears on its line span.

## Mix (24 cases, 12 plan / 12 abstain)

| category | n | expected |
|---|---:|---|
| plain install + run | 6 | plan |
| omitted prerequisite | 4 | abstain |
| monorepo / wrong section | 3 | plan (the right section) |
| file creation / .env / secret | 3 | abstain |
| interactive generator | 3 | abstain |
| library / test-only | 3 | plan |
| Docker | 2 | abstain |

21 of the repositories come from the live ColdStart gallery (`/api/gallery`, 2026-12-11), at the
same SHAs it ran. Three more are well-known repositories: withastro/astro, t3-oss/create-t3-app and
hagopj13/node-express-boilerplate. Three gallery repositories were not used, because their category
was already full or their label was unclear: dundee/gdu, fastify/fastify and vercel/serve.

## Arms

- **rules**: `ruleBased()` from runner/extract.mjs, with no model.
- **prune_one_pass**: `buildChain` + `runChain` from runner/extract.mjs. It uses the same prompt
  and the same truncated README context as production, with Prune only and model
  `gemini-3.5-flash-lite`. The accepted plan is what production keeps: `onlyFromReadme` +
  `validateSteps`.
- **prune_coverage**: the one-pass draft, plus a second Prune call (`runner/coverage.mjs`) that
  reads the full line-numbered README. A fixed rule in code turns its report into a verdict: any
  finding, `complete != true`, or a failed call means **abstain**.
- **prune_coverage_v2**: the same, with the one allowed prompt revision (`COVERAGE_PROMPT=v2`: the runner's
  tool list, plus "a library's install + usage section is its quickstart"). It is scored on a rerun of the 24
  (`runs-rerun.jsonl`, both prompts on the same drafts) and on 8 held-out READMEs (`labels-holdout.json`,
  committed before any run; `runs-holdout.jsonl`). v2 did not beat v1 on the held-out set, so production keeps v1.

`node scripts/eval-score.mjs` also writes `web/assets/prune-eval.json` (arm summaries only), which the /prune page renders.
- Each Prune arm runs twice on identical input (run 1, then run 2), which measures Prune's
  cache miss against its cache hit.

## Scores (scripts/eval-score.mjs)

- **exact plan**:
  - plan cases: the plan's commands, minus optional steps, equal required_steps in order;
  - abstain cases: the arm abstained.
- **required-step recall**: over plan cases, the share of required commands present in the plan.
- **correct abstentions**: abstain-labelled cases where the arm produced no plan.
- **false README-blame risk**: abstain-labelled cases where the arm returned a plan it treats as
  complete. Rules and one-pass have no completeness check, so any plan counts.
- **latency**: p50 per call, split by Prune's reported cache miss or hit.
- **cost**: the sum of `prune_metadata.cost_with_prune_usd`, as Prune reported it.

Reproduce: `export PRUNE_API_KEY=…; node scripts/eval-extract.mjs && node scripts/eval-score.mjs`.
Raw per-call records are written to eval/runs.jsonl.
