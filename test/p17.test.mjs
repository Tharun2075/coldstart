// P17: runner fixes from the fresh-30 holdout, on synthetic commands, logs and trees only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { adaptCommand, missingServerStep, nodePin, readmeServerLine, retryFor, windowsLine } from "../runner/adapt.mjs";
import { detectStandard, readmePage, startScript } from "../runner/infer.mjs";
import { installOnly } from "../runner/extract.mjs";
import { cloneAliases } from "../runner/cdfold.mjs";

const SERVER_RE = /\b(npm|pnpm|yarn|bun)\s+(run\s+)?(dev|start|serve|preview)\b|manage\.py\s+runserver/;

test("Windows lines become Linux lines; npm and pip lines are left alone", () => {
  assert.equal(windowsLine("py -3.11 -m venv .venv"), "python3 -m venv .venv");
  assert.equal(windowsLine(".\\.venv\\Scripts\\Activate.ps1"), ". .venv/bin/activate");
  assert.equal(windowsLine("venv\\Scripts\\activate"), ". venv/bin/activate");
  assert.equal(windowsLine("copy .env.example .env"), "cp .env.example .env");
  assert.equal(windowsLine("python backend\\app.py"), "python backend/app.py");
  assert.equal(windowsLine("npm install"), "npm install");
  assert.equal(windowsLine("pip install -r requirements.txt"), "pip install -r requirements.txt");
  const a = adaptCommand("py -3.11 -m venv .venv");
  assert.equal(a.command, "python3 -m venv .venv");
  assert.match(a.notes.join(" "), /Windows/);
});

test("npm ci with a stale lock file is retried as npm install", () => {
  const r = retryFor("npm ci", 'npm error code EUSAGE\nnpm error Run "npm help ci" for more info');
  assert.equal(r.command, "npm install");
});

test("nodemon Permission denied gets chmod on the bin folder", () => {
  const r = retryFor("npm run dev", "sh: 1: nodemon: Permission denied");
  assert.match(r.command, /^chmod \+x node_modules\/\.bin\/\*/);
});

test("OpenSSL 3 failure from webpack 4 / old CRA retries with the legacy provider", () => {
  const r = retryFor("npm start", "Error: error:0308010C:digital envelope routines::unsupported");
  assert.match(r.command, /NODE_OPTIONS=--openssl-legacy-provider/);
  assert.equal(retryFor(r.command, "Error: error:0308010C:digital envelope routines::unsupported"), null);
});

test("next start without a build retries with dev only when a dev script exists", () => {
  const log = "Error: Could not find a production build in the '.next' directory. Try building your app with 'next build'";
  assert.equal(retryFor("npm start", log, { hasDev: true }).command, "npm run dev");
  assert.equal(retryFor("npm start", log, { hasDev: false }), null);
});

test("dev is preferred over a production-only start script", () => {
  assert.equal(startScript({ start: "next start", dev: "next dev" }), "dev");
  assert.equal(startScript({ start: "react-scripts start", dev: "vite" }), "start");
  assert.equal(startScript({ dev: "vite" }), "dev");
});

test("README lines with headings or trailing comments still count as the start line", () => {
  const isS = (c) => SERVER_RE.test(c);
  assert.equal(readmeServerLine("```\nnpm run dev     # Vite dev server\n```", isS), "npm run dev");
  assert.equal(readmeServerLine("#### `npm start`", isS), "npm start");
  assert.equal(readmeServerLine("7. run command: manage.py runserver", isS), "python manage.py runserver");
  const a = missingServerStep([{ command: "npm install" }], "VITE_KEY=x\n```\nnpm run dev  # Vite\n```", isS, ["VITE_KEY"], () => "5173");
  assert.equal(a?.step.command, "npm run dev");
});

test("install-only plans are detected; plans with a run line are not", () => {
  const isS = (c) => SERVER_RE.test(c);
  assert.equal(installOnly([{ command: "npm install" }], isS), true);
  assert.equal(installOnly([{ command: "pip install -r requirements.txt" }], isS), true);
  assert.equal(installOnly([{ command: "npm install" }, { command: "npm start" }], isS), false);
  assert.equal(installOnly([{ command: "pip install flask" }, { command: "python app.py" }], isS), false);
  assert.equal(installOnly([{ command: "git clone x" }], isS), false);
});

test("the standard start for an install-only node repo is a server step", async () => {
  const files = new Set(["package.json"]);
  const std = await detectStandard({ files, read: async () => JSON.stringify({ scripts: { start: "next start", dev: "next dev" }, dependencies: { next: "14" } }) });
  const srv = (std?.steps ?? []).filter((s) => s.kind === "server");
  assert.equal(srv.length, 1);
  assert.match(srv[0].command, /dev/);
  assert.equal(srv[0].inferred, true);
});

test("a cd after a bare repo URL and 'Navigate to the project directory' is the clone folder", () => {
  const md = "git clone https://github.com/a/WeatherDashBoard\n\nNavigate to the project directory\n\ncd weather-dashboard\n";
  assert.ok(cloneAliases(md).includes("weather-dashboard"));
});

test("P17 fix 3: nodePin reads .nvmrc, .node-version and engines into one supported major", () => {
  assert.deepEqual(nodePin({ engines: "^18 || ^16 || ^14.19" })?.version, "18");
  assert.equal(nodePin({ nvmrc: "v16.13.0" })?.version, "16");
  assert.equal(nodePin({ nodeVersion: "16.x" })?.version, "16");
  assert.equal(nodePin({ engines: ">=14 <19" })?.version, "18");
  assert.equal(nodePin({ engines: ">=16" }), null);
  assert.equal(nodePin({ nvmrc: "lts/*" }), null);
  assert.equal(nodePin({ engines: "^12" }), null);
});

test("P17 fix 6: the judge brief names the cause the log shows", async () => {
  const { errorClass, triedFacts } = await import("../runner/brief.mjs");
  assert.match(errorClass({ status: "failed", log_tail: "unable to get image: permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock: Get \"http://%2Fvar%2Frun%2Fdocker.sock/v1.47/containers/json\": dial unix /var/run/docker.sock: connect: permission denied\nmake: *** [dev] Error 1 environment variable" }), /Docker/);
  assert.match(errorClass({ status: "failed", exit_code: 127, log_tail: "> nodemon server.js\nsh: 1: nodemon: Permission denied" }), /permission denied, not missing/);
  assert.match(errorClass({ status: "failed", exit_code: 1, log_tail: "npm error `npm ci` can only install packages when your package.json and package-lock.json are in sync.\nnpm error Run \"npm help ci\" for more info missing env key" }), /npm ci failed/);
  assert.equal(errorClass({ status: "failed", exit_code: 127, log_tail: "sh: 1: foo: not found" }), "a tool is not installed (command not found)");
  const t = triedFacts({ runner_notes: ["README installs but never starts the app; added the standard start 'npm run dev' from package.json"] }, [{ index: 0, command: "npm install", status: "passed", exit_code: 0 }], "steps_passed");
  assert.ok(t.some((f) => /never starts the app/.test(f.text)));
});

test("a README line 'run frontend/HomePage/index.html' names the page: served when plain, honest skip when it needs a wallet", async () => {
  const readme = "## Webpage\nrun frontend/HomePage/index.html\nrun frontend/SecondPage/index.html\n";
  const files = new Set(["frontend/HomePage/index.html", "frontend/HomePage/1.js", "frontend/SecondPage/index.html"]);
  assert.equal(readmePage(readme, files), "frontend/HomePage/index.html");
  assert.equal(readmePage("Open `./site/home.html` in your browser", new Set(["site/home.html"])), "site/home.html");
  assert.equal(readmePage("run frontend/Missing/index.html", files), null);
  const plain = { "frontend/HomePage/index.html": '<script src="1.js"></script>', "frontend/HomePage/1.js": "console.log(1)", "frontend/SecondPage/index.html": "<p></p>" };
  const p = await detectStandard({ files, read: async (f) => plain[f] ?? null, readme });
  assert.equal(p.from, "frontend/HomePage/index.html");
  assert.match(p.steps[0].ready_url, /^http:\/\/127\.0\.0\.1:8000\/index\.html$/);
  assert.equal(p.steps[0].cwd, "frontend/HomePage");
  assert.match(p.note, /README names the page frontend\/HomePage\/index\.html/);
  const dapp = { ...plain, "frontend/HomePage/1.js": "const provider = new ethers.providers.Web3Provider(window.ethereum)" };
  const q = await detectStandard({ files, read: async (f) => dapp[f] ?? null, readme });
  assert.equal(q.steps.length, 0);
  assert.match(q.reason, /wallet/);
  assert.equal(q.readme_page, "frontend/HomePage/index.html");
});
