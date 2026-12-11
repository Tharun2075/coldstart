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
