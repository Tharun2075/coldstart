# Brand check

Run 2026-12-12T08:20Z on commit bb9d0e8. Both checks pass with 0 off-lock colours.

Every colour in the app pages (`web/card.html`, `web/batch.html`, `web/prune.html`, `web/security.html`), the landing
page (`web/index.html`), the logo SVG and the README must be a `BRAND.lock` token, copied exactly. The repo's `BRAND.lock`
is byte-identical to the house lock (sha256 starts 4afb0451d600).

## Repo check: `node scripts/brand-check.mjs` (exit 0)

```
brand-check (repo): PASS 12 files against 24 BRAND.lock colours, 0 off-lock
```

It scans every CSS, HTML, JS and SVG file under `web/` plus `README.md`. It looks for hex, rgb()/hsl() and named colours.

## House check: `brand-check . --lock BRAND.lock --exclude node_modules` (exit 0)

```
brand-check: PASS coldstart v1 (58 files, 28 colour literals, 0.21s)
```

## What is not scanned

The README screenshots (`docs/shots/*.png`) and the PNG icons are pictures. Neither tool reads pixels. The screenshots
are captures of the pages checked above.
