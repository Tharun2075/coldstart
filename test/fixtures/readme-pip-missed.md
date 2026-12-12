# KFS-Proof

Compare the cash a borrower expects to receive with the instalments they have agreed to pay. Inspect the original clause before asking the lender to clarify a fee.

## Open the dashboard

Download **KFS-Proof-Dashboard.html** and open it in a current desktop browser. No server, login or build is needed. Upload two selectable-text PDFs or click any fictional loan. The links below each loan download its original documents. Inside a review, choose **Print / Save PDF** to keep a summary with evidence and lender questions.

| Sample | What to check | Result |
|---|---|---|
| Nila Credit | ₹3,500 service charge, 4% conditional takeover clause | ₹95,000 expected deposit and ₹1,08,000 in instalments before unresolved fees |
| Copperleaf Finance | KFS says ₹2,500, agreement says ₹6,500 | Possible deposits of ₹2,47,500 or ₹2,43,500 |
| Coastline Credit | Equivalent fee names | ₹73,500 deposit and ₹80,000 in instalments |
| Vale Finance | Monthly amount omitted | ₹1,47,000 deposit, repayments unknown |

The standalone file embeds the eight fictional PDFs and Mozilla PDF.js 5.6.205 (legacy build, Apache 2.0, see vendor/PDFjs-LICENSE). It extracts text and page locations in the browser and applies local TypeScript rules each time. Uploaded PDFs stay in memory in the current tab. Refresh, return to the dashboard or delete the review to clear it. Local question matching covers deposits, fees, repayments and switching lenders. The full server version adds optional sponsor access and refresh recovery.

## Start the server version

Run `bash start.command` from this folder on macOS. The script installs missing dependencies into a project virtual environment on first launch. Open http://127.0.0.1:8121 and stop with Control-C.

For a clean installation use Python 3.14 and these commands from the unzipped directory.

```sh
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
python -m uvicorn backend.main:app --host 127.0.0.1 --port 8121 --no-access-log
```

Open http://127.0.0.1:8121 and click **Try a sample loan**. The full app reruns both documents through the selected pipeline. It defaults to local rules. No account is required for local mode.

## How the server version works

- FastAPI accepts two text PDFs, each at most 8 MB and 20 pages. A subprocess uses PDFium to read text and page coordinates and render page images. The UI draws highlights on those images. PDFium replaces PyMuPDF and PDF.js here. This keeps one coordinate system for both tasks.
- The React 19 and TypeScript frontend uses esbuild and custom CSS. A single FastAPI process serves the bundle and API on the same origin. The static bundle can also be embedded into a portable HTML file.
- Local extraction looks for English fixed monthly INR terms, same-line amounts and named fee sections. Fee matching considers type, timing and amount. Identical processing deductions count once. Money uses integer paise. The conditional example rounds to the nearest paisa.
- Live mode asks Featherless for typed terms and question intent. A quote must occur on the stated page. Independent readings are compared with the extraction. Additional terms must match amount and label checks. Model-only unverified numbers do not enter totals. The calculation and answer functions run locally.
- The temporary review requires a random header token and a separate HTTP-only browser cookie. The token lives in session storage for refresh. Sessions expire after 30 minutes. A sweep removes expired entries within 15 seconds. Starting over deletes the current review. Closing the server clears memory. Use one worker. There is no persistent review history.
- Uploaded files may spool to temporary OS storage during upload. No long-term PDF or voice archive is created. Live mode sends selected financial lines and questions to Featherless. Basic masking is incomplete and names or identifiers may remain. Gnani receives recorded audio only on use. External retention depends on the providers. Use synthetic documents for demos.

## Optional live checks

Revoke any keys previously shared in chat. Copy backend/.env.example to backend/.env only if absent. Use private replacement credentials and keep this file out of version control. Do not add secrets to the frontend.

- [Featherless](https://featherless.ai/account/api-keys) uses FEATHERLESS_API_KEY and FEATHERLESS_MODEL. Use the exact ID of an accessible instruction model. If blank, the smoke check attempts a small Qwen model from the live catalogue. The check sends a fictional ₹500 fee. [API guide](https://featherless.ai/docs/quickstart-guide)
- [Gnani](https://app.gnani.ai/) uses GNANI_API_KEY. Leave GNANI_VERIFIED_LANGUAGES empty. Run `python3 -m backend.smoke` on macOS to test both providers. This uses the Mac speech synthesizer to make a short English WAV. With a different OS, supply `--wav question.wav`. For Hindi use `--lang hi-IN --wav hindi.wav` with a synthetic question containing the word बैंक. Successful checks save the model and tested language codes. [Prisma REST reference](https://docs.gnani.ai/api/STT/speech-to-text)
- Restart the server and opt in to Featherless on the upload screen. Live errors are visible. Select local mode explicitly to retry offline. No speech synthesis or Odia is advertised. Verify each spoken language with a human before the pitch.
- In **Ask about my loan**, permit the mic, record “What happens if I switch banks?”, stop, verify or edit the transcript and send. Try denying permission and confirm typing still works. Audio uses a 16 kHz mono WAV capped at about 29 seconds. The browser capture path requires a real device check.

## Development and verification

Use Node 24 and npm 11. A clean offline npm ci passed on Apple Silicon. Other platforms are untested. The Python pins reflect the installed runtimes. A fresh network installation was not tested.

```sh
npm ci
npm run lint
npm run check
npm run build
python3 -m backend.generate
python3 -m unittest discover -s tests -v
python3 -m backend.preview
```

Generation uses Georgia on macOS. Set KFS_FONT to a rupee-capable TTF elsewhere. Run the generator before rebuilding the portable HTML. The compiled UI is committed. After frontend edits, run npm run build and then python3 -m backend.preview.

For the offline extraction test install the optional test-only canvas module with `npm install --no-save --package-lock=false @napi-rs/canvas` and run `node tests/offline.cjs`. This exercises the actual embedded PDF data and file inputs in Node with a data URL import in place of the browser blob URL.

For the end-to-end checks, start the local app, then run in another terminal with Playwright installed.

```sh
npm install --no-save --package-lock=false playwright
npx playwright install chromium
node tests/browser.cjs
```

The browser script checks sample review, calculations, deep links, copy, Q&A, refresh, deletion and clean uploads at 1440 and 390 pixels. It creates local screenshots. It has not been run in the restricted build environment.

## Limits

This is an English-language document prototype. No OCR, variable schedules, APR calculation, lender compliance ruling or legal advice. Empty text pages trigger a replacement request. Image-only sections on otherwise readable pages, complex columns, unusual synonyms, nonstandard triggers, multiple similar fees and split amounts can be missed. Check the originals. The viewer uses page images with extracted quotes. It cannot edit the PDF. Numeric corrections require a corrected upload. The app is intended for local use with synthetic files, not public or multi-user deployment.

## Sponsor status

Featherless extraction and classification and Gnani transcription have backend adapters. Neither has been verified with a live account here. The portable dashboard uses local rules only. No sponsor response was simulated as live. Adaption is omitted.

ArgosX has not scanned this app. Its [official FAQ](https://getargosx.com/faq) describes a URL-based review. No event-specific workflow was verified. Obtain the organizer guide and authorize a reachable test environment containing only fictional data before submitting any URL. Record real findings, fixes and a rescan at that point. No repository was shared or deployed.
