# Extraction benchmark results

Run 2026-12-11T20:46:59.065Z. Model gemini-3.5-flash-lite through Prune (https://api.withprune.com/v1). 24 labelled READMEs (12 plan, 12 abstain); labels and rule in eval/README.md. Accuracy is scored on run 1; run 2 repeats the identical request to measure Prune's cache.

| Arm | Exact plans | Required-step recall (plan cases) | Correct abstentions | False README-blame risk | Over-abstentions | p50 latency miss | p50 latency hit | Reported cost (USD) | Receipts |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Rules only | 12/24 (50%) | 92.9% (26/28) | 8/12 | 4/12 | 0/12 | 0 ms (local) | n/a | 0 (no call) | n/a |
| Prune one-pass | 16/24 (66.7%) | 92.9% (26/28) | 6/12 | 6/12 | 0/12 | 3651 ms (n=3) | 246 ms (n=45) | 0.000332 | 48/48 |
| Prune draft + coverage | 18/24 (75%) | 60.7% (17/28) | 11/12 | 1/12 | 3/12 | 2797 ms (n=17) | 296 ms (n=19) | 0.0046 (+draft = 0.004932) | 36/36 |

Coverage arm end to end (draft + coverage call), p50: run 1 3129 ms, run 2 551 ms.

Cache hits: one-pass run 1 21/24, run 2 24/24; coverage run 1 1/18, run 2 18/18 (a coverage call is skipped when the draft is empty). Reported cost without Prune: one-pass 0.003374, coverage 0.009607.

## Per case (run 1)

| id | repo | category | label | rules | one-pass | + coverage | coverage reason (first) |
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
