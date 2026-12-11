// Loopback screenshot, run as the unprivileged `coldstart` user with a cleared
// environment (no OIDC request variables, no tokens). Chrome's sandbox stays on.
// Usage: node shot.mjs <loopback-url>  -> prints one JSON line {ok, data, sandbox, error}
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");
const url = process.argv[2];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d{2,5}(\/\S*)?$/.test(url || "")) {
  console.log(JSON.stringify({ ok: false, error: "not a loopback URL" }));
  process.exit(0);
}
let browser;
try {
  browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", headless: true, chromiumSandbox: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(url, { waitUntil: "load", timeout: 20000 }).catch(() => {});
  await sleep(1500);
  let buf = await page.screenshot({ type: "jpeg", quality: 60 });
  if (buf.length > 150 * 1024) {
    await page.setViewportSize({ width: 960, height: 600 });
    buf = await page.screenshot({ type: "jpeg", quality: 35 });
  }
  console.log(JSON.stringify({ ok: true, sandbox: true, data: `data:image/jpeg;base64,${buf.toString("base64")}` }));
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: String(e.message).slice(0, 500) }));
} finally {
  await browser?.close().catch(() => {});
}
