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
