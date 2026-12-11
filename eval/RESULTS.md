# Extraction benchmark results

Run 2026-12-11T20:46:59.065Z. Model gemini-3.5-flash-lite through Prune (https://api.withprune.com/v1). 24 labelled READMEs (12 plan, 12 abstain); labels and rule in eval/README.md. Accuracy is scored on run 1; run 2 repeats the identical request to measure Prune's cache. This first run used coverage prompt v1 only; v2 is compared below.

| Arm | Exact plans | Required-step recall (plan cases) | Correct abstentions | False README-blame risk | Over-abstentions | p50 latency miss | p50 latency hit | Reported cost (USD) | Receipts |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Rules only | 12/24 (50%) | 92.9% (26/28) | 8/12 | 4/12 | 0/12 | 0 ms (local) | n/a | 0 (no call) | n/a |
| Prune one-pass | 16/24 (66.7%) | 92.9% (26/28) | 6/12 | 6/12 | 0/12 | 3651 ms (n=3) | 246 ms (n=45) | 0.000332 | 48/48 |
| Prune draft + coverage v1 | 18/24 (75%) | 60.7% (17/28) | 11/12 | 1/12 | 3/12 | 2797 ms (n=17) | 296 ms (n=19) | 0.0046 (+draft = 0.004932) | 36/36 |

Coverage arm end to end (draft + coverage call), p50: run 1 3129 ms, run 2 551 ms.

Cache hits: one-pass run 1 21/24, run 2 24/24; coverage run 1 1/18, run 2 18/18 (a coverage call is skipped when the draft is empty). Reported cost without Prune: one-pass 0.003374, coverage 0.009607.

## Per case (run 1)

| id | repo | category | label | rules | one-pass | + coverage v1 | coverage reason (first) |
|---|---|---|---|---|---|---|---|
| c01 | 11ty/eleventy-base-blog | plain | plan | plan ✗ 2/2 | plan ✗ 2/2 | plan ✗ 2/2 |  |
| c02 | iktakahiro/dddpy | plain | plan | plan ✗ 2/2 | plan ✓ 2/2 | abstain ✗ 0/2 | omitted prerequisite: Python 3.13 or higher |
| c03 | sveltejs/realworld | plain | plan | plan ✓ 2/2 | plan ✓ 2/2 | plan ✓ 2/2 |  |
| c04 | zeon-studio/astroplate | plain | plan | plan ✗ 2/2 | plan ✓ 2/2 | plan ✓ 2/2 |  |
| c05 | vuejs/vue-hackernews-2.0 | plain | plan | plan ✗ 2/2 | plan ✓ 2/2 | plan ✓ 2/2 |  |
| c06 | RicardoValdovinos/vite-react-boilerplate | plain | plan | plan ✗ 2/2 | plan ✓ 2/2 | plan ✓ 2/2 |  |
| c07 | httpie/cli | omitted_prereq | abstain | abstain ✓ | abstain ✓ | abstain ✓ | empty draft |
| c08 | pallets/click | omitted_prereq | abstain | abstain ✓ | abstain ✓ | abstain ✓ | empty draft |
| c09 | pallets/flask | omitted_prereq | abstain | abstain ✓ | plan ✗ | abstain ✓ | omitted prerequisite: Python dependencies or editable install of Flask |
| c10 | gin-gonic/gin | omitted_prereq | abstain | abstain ✓ | abstain ✓ | abstain ✓ | empty draft |
| c11 | http-party/http-server | wrong_section | plan | plan ✓ 2/2 | plan ✓ 2/2 | plan ✓ 2/2 |  |
| c12 | stevedylandev/bhvr | wrong_section | plan | plan ✗ 1/2 | plan ✗ 0/2 | plan ✗ 0/2 |  |
| c13 | wobsoriano/v-dashboard | wrong_section | plan | plan ✓ 2/2 | plan ✓ 2/2 | plan ✓ 2/2 |  |
| c14 | openai/openai-quickstart-node | file_or_env | abstain | abstain ✓ | plan ✗ | abstain ✓ | cannot execute (secret): export OPENAI_API_KEY=<your-api-key> |
| c15 | tj/commander.js | file_or_env | abstain | plan ✗ | plan ✗ | abstain ✓ | omitted prerequisite: npm install |
| c16 | hagopj13/node-express-boilerplate | file_or_env | abstain | plan ✗ | plan ✗ | plan ✗ |  |
| c17 | withastro/astro | interactive | abstain | plan ✗ | plan ✗ | abstain ✓ | wrong section: The plan installs the package globally/locally as a consumer instead of setting up the reposito |
| c18 | t3-oss/create-t3-app | interactive | abstain | abstain ✓ | plan ✗ | abstain ✓ | cannot execute (interactive): npm create t3-app@latest |
| c19 | junegunn/fzf | interactive | abstain | abstain ✓ | abstain ✓ | abstain ✓ | empty draft |
| c20 | mfridman/tparse | library | plan | plan ✗ 2/3 | plan ✓ 3/3 | plan ✓ 3/3 |  |
| c21 | spf13/cobra | library | plan | plan ✓ 2/2 | plan ✓ 2/2 | abstain ✗ 0/2 | wrong section: The draft takes instructions for users installing the library in their own project rather than  |
| c22 | expressjs/express | library | plan | plan ✗ 5/5 | plan ✓ 5/5 | abstain ✗ 0/5 | wrong section: The plan uses the Quick Start section for building a new application with express-generator rat |
| c23 | nickjj/docker-flask-example | docker | abstain | plan ✗ | abstain ✓ | abstain ✓ | empty draft |
| c24 | Yooooomi/your_spotify | docker | abstain | abstain ✓ | abstain ✓ | abstain ✓ | empty draft |

✓ = exact (plan cases: required commands in order, optional steps allowed; abstain cases: no plan). Raw calls: eval/runs.jsonl. Scores: eval/results.json.

## Coverage prompt v1 vs v2 on the 24 (rerun 2026-12-11T21:07:22.352Z)

Only the coverage call is rerun, for both prompts, on the run-1/run-2 drafts recorded above, so both prompts judge identical plans. The v1 numbers here can differ slightly from the first table because the model is not deterministic on a cache miss.

| Arm | Exact plans | Required-step recall (plan cases) | Correct abstentions | False README-blame risk | Over-abstentions | p50 latency miss | p50 latency hit | Reported cost (USD) | Receipts |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Prune draft + coverage v1 | 18/24 (75%) | 53.6% (15/28) | 11/12 | 1/12 | 4/12 | 2403 ms (n=10) | 290 ms (n=26) | 0.002317 | 36/36 |
| Prune draft + coverage v2 | 19/24 (79.2%) | 85.7% (24/28) | 9/12 | 3/12 | 1/12 | 3403 ms (n=18) | 295 ms (n=18) | 0.005565 | 36/36 |

| id | repo | label | v1 | v2 | v2 reason (first) |
|---|---|---|---|---|---|
| c01 | 11ty/eleventy-base-blog | plan | abstain ✗ 0/2 | abstain ✗ 0/2 | ordering: The plan creates and cds into 'my-blog-name' and then tries to run npm install, but the repository i |
| c02 | iktakahiro/dddpy | plan | abstain ✗ 0/2 | plan ✓ 2/2 |  |
| c12 | stevedylandev/bhvr | plan | plan ✗ 0/2 | plan ✗ 0/2 |  |
| c15 | tj/commander.js | abstain | abstain ✓ | plan ✗ |  |
| c16 | hagopj13/node-express-boilerplate | abstain | plan ✗ | plan ✗ |  |
| c17 | withastro/astro | abstain | abstain ✓ | plan ✗ |  |
| c21 | spf13/cobra | plan | abstain ✗ 0/2 | plan ✓ 2/2 |  |
| c22 | expressjs/express | plan | abstain ✗ 0/5 | plan ✓ 5/5 |  |

Rows listed: cases where v1 and v2 differ or v2 is not exact. Raw calls: eval/runs-rerun.jsonl. Scores: eval/results-rerun.json.

## Held-out set (8 READMEs, run 2026-12-11T21:10:32.604Z)

Labels in eval/labels-holdout.json were committed before any v2 call on them; none of the 8 is in the 24. 4 plan, 4 abstain. Full draft + coverage, both prompts, 2 runs.

| Arm | Exact plans | Required-step recall (plan cases) | Correct abstentions | False README-blame risk | Over-abstentions | p50 latency miss | p50 latency hit | Reported cost (USD) | Receipts |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Rules only | 1/8 (12.5%) | 50% (4/8) | 0/4 | 4/4 | 1/4 | 0 ms (local) | n/a | 0 (no call) | n/a |
| Prune one-pass | 3/8 (37.5%) | 62.5% (5/8) | 1/4 | 3/4 | 0/4 | 1999 ms (n=4) | 326 ms (n=10) | 0.000463 | 14/16 |
| Prune draft + coverage v1 | 4/8 (50%) | 0% (0/8) | 4/4 | 0/4 | 4/4 | 4122 ms (n=3) | 289 ms (n=7) | 0.000822 (+draft = 0.001285) | 10/10 |
| Prune draft + coverage v2 | 4/8 (50%) | 25% (2/8) | 3/4 | 1/4 | 3/4 | 2600 ms (n=3) | 290 ms (n=7) | 0.000893 (+draft = 0.001356) | 10/10 |

| id | repo | category | label | rules | one-pass | + v1 | + v2 | v2 reason (first) |
|---|---|---|---|---|---|---|---|---|
| h01 | sveltejs/template | wrong_section | plan | plan ✗ 0/2 | plan ✗ 0/2 | abstain ✗ 0/2 | abstain ✗ 0/2 | omitted prerequisite: npm install |
| h02 | heroku/node-js-getting-started | plain | plan | plan ✗ 2/2 | plan ✓ 2/2 | abstain ✗ 0/2 | plan ✓ 2/2 |  |
| h03 | Textualize/rich | library | plan | plan ✓ 2/2 | plan ✓ 2/2 | abstain ✗ 0/2 | abstain ✗ 0/2 | coverage call failed: Prune edge firewall blocked this request (HTTP 403, HTML 'Blocked' page) |
| h04 | louislam/uptime-kuma | version_req | plan | abstain ✗ 0/2 | plan ✗ 1/2 | abstain ✗ 0/2 | abstain ✗ 0/2 | coverage call failed: Prune edge firewall blocked this request (HTTP 403, HTML 'Blocked' page) |
| h05 | typicode/json-server | file_or_env | abstain | plan ✗ | plan ✗ | abstain ✓ | abstain ✓ | cannot execute (file_creation): npx json-server db.json |
| h06 | vercel/ai-chatbot | file_or_env | abstain | plan ✗ | plan ✗ | abstain ✓ | abstain ✓ | cannot execute (secret): vercel link |
| h07 | BurntSushi/ripgrep | omitted_prereq | abstain | plan ✗ | abstain ✓ | abstain ✓ | abstain ✓ | empty draft |
| h08 | chalk/chalk | library | abstain | plan ✗ | plan ✗ | abstain ✓ | plan ✗ |  |

Raw calls: eval/runs-holdout.jsonl. Scores: eval/results-holdout.json.

## Notes on run 2026-12-11T20:46:59Z (read from eval/runs.jsonl)

- **Coverage effect.**
  - Correct abstentions rose from 6/12 (one-pass) to 11/12.
  - False README-blame risk fell from 6/12 to 1/12. The one case left is c16 node-express-boilerplate: the
    plan was judged complete, but the app needs MongoDB.
  - The cost was 3 over-abstentions out of 12 plan cases:
    - c02: "Python 3.13 or higher" was flagged as missing;
    - c21 and c22: the library sections were called the wrong section.
  - Because of those, accepted-plan recall fell from 26/28 to 17/28. The drafts themselves are identical
    to the one-pass plans, so their recall stays 26/28.
- **Coverage misses.** It approved c01, where the plan keeps `mkdir my-blog-name; cd my-blog-name`
  before `npm install`. It also approved c12, the bhvr generator in a monorepo.
- **Cache.**
  - 21 of the 24 one-pass requests were already cache hits on run 1. Production gallery runs had sent the
    same prompt and README earlier, and Prune caches per tenant.
  - Only the 3 repositories outside the gallery were one-pass misses.
  - Every run-2 call was a hit (24/24 one-pass, 18/18 coverage), and every plan in run 2 was the same as in
    run 1.
- **Cost.** All cost figures are what Prune reports in `prune_metadata`. A hit is reported as $0. The
  benchmark asked for no billing step, and no billing was set up.
- **Receipts.** Every Prune call returned a receipt signature (`x-prune-receipt-signature` header or
  `prune_metadata.receipt_signature`). It was recorded as present and was not verified here.

## Notes on round 2 (coverage prompt v2, held-out set), 2026-12-11

- **One revision, judged on a held-out set.** v2 adds three general rules to v1: the runner baseline (a version met
  by the baseline, or provisioned by uv/corepack, is not missing), "for a library/CLI README the install + usage
  section is the quickstart", and a working-directory rule (a new empty folder made with mkdir + cd is not the repo).
  The 8 held-out READMEs (eval/labels-holdout.json) were labelled and committed (fa16de2) before v2 ever ran on them.
- **On the 24 (same recorded drafts for both prompts):** v2 fixes the three over-abstentions it targeted
  (c02 dddpy, c21 cobra, c22 express) and lifts accepted-plan recall from 15/28 to 24/28, but false README-blame
  risk rises from 1/12 to 3/12 (c15 commander.js and c17 astro newly approved).
- **On the held-out 8:** exact plans tie at 4/8. v2 recovers h02 (heroku) but newly approves h08 chalk, a
  code-only library README, so false README-blame risk goes 0/4 -> 1/4.
- **Decision: v1 stays the product default** (runner/coverage.mjs; `COVERAGE_PROMPT=v2` opts in). v2 did not beat
  v1 on the held-out set and is worse on the most expensive error (blaming a README that is fine).
- **Working-directory rule as code, not prompt.** The eleventy plan (mkdir my-blog-name; cd my-blog-name; npm
  install) is caught by a fixed rule in `freshDirProblem` that runs on every plan with no model call. Over every
  recorded draft (24 + 8, all arms) it fires only on c01. v1 also abstained on c01 in the rerun, for another reason.
- **dddpy caveat.** "Python >= 3.13" is met only because uv installs the requested Python; the runner's system
  Python is 3.12.
- **Prune edge firewall.** 3 of the 8 held-out READMEs drew an HTML "Blocked" page (HTTP 403) from Prune's edge
  instead of a model answer: the ripgrep draft call, and the coverage calls for rich and uptime-kuma. No Shield
  audit event was logged for them, so this is not the prompt-injection rail. The harness records such a call as
  that call's error and goes on; the product falls through to the next provider, as for a 5xx.
- **Coverage cache.** Every held-out coverage call in run 2 was a cache hit; run-1 misses add 3 miss samples per
  prompt (n is still small).
