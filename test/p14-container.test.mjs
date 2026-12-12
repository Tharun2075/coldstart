// P14: repositories whose only way to start is a Dockerfile or a compose file. Synthetic fixtures only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeProblems, outsideLinks, parseComposePs, parseDockerPort, pickFile, RAW_KEYS, rawComposeProblems, useContainer, validateContainer } from "../runner/container.mjs";
import { buildFinal, containerArtifact, pinnedJson } from "../runner/publish.mjs";
import { galleryCounts, verdictOf } from "../src/validate.ts";

const SHA = "a".repeat(40);
const plan = (extra = {}) => ({ owner: "acme", name: "demo-app", sha: SHA, steps: [], error: null, ...extra });
const art = (extra = {}) => ({ v: 1, source: "dockerfile", file: "Dockerfile", started: true, http_status: 200, host_port: 49153,
  first_bytes: "<html>hello</html>", reason: "", ...extra });
const J = (o) => JSON.stringify(o);

test("container path: only plans with no README steps (or a standard-files plan), never a shield block or another error", () => {
  assert.equal(useContainer(plan()), true);
  assert.equal(useContainer(plan({ error: "no README found at this commit" })), true);
  assert.equal(useContainer(plan({ steps: [{ command: "npm start" }], inferred: { from: "package.json" } })), true);
  assert.equal(useContainer(plan({ steps: [{ command: "npm start" }] })), false, "README steps exist: the normal path owns it");
  assert.equal(useContainer(plan({ shield_block: true })), false);
  assert.equal(useContainer(plan({ error: "Could not resolve the commit" })), false);
  assert.equal(useContainer(plan({ sha: "main" })), false);
  assert.equal(useContainer(plan({ owner: "a b" })), false);
  assert.equal(useContainer(plan({ name: ".." })), false);
  assert.equal(useContainer(null), false);
});

test("file pick: compose before Dockerfile, root before one folder down, skipped folders ignored", () => {
  assert.deepEqual(pickFile(["Dockerfile", "docker-compose.yml"]), { source: "compose", file: "docker-compose.yml" });
  assert.equal(pickFile(["Dockerfile", "api/compose.yaml"]).file, "Dockerfile");
  assert.equal(pickFile(["server/Dockerfile"]).file, "server/Dockerfile");
  assert.equal(pickFile(["examples/Dockerfile", "README.md"]), null);
  assert.equal(pickFile(["Dockerfile.dev", "package.json"]), null);
});

test("artifact: a well-formed one is accepted and cleaned", () => {
  const c = validateContainer(J(art({ first_bytes: "ok\u0007‮<b>" })), plan());
  assert.equal(c.started, true);
  assert.equal(c.http_status, 200);
  assert.equal(c.first_bytes, "ok<b>", "control and bidi characters are dropped; HTML stays text (textContent on the card)");
  assert.ok(validateContainer(J(art({ source: "compose", file: "deploy/docker-compose.yml" })), plan()));
});

test("artifact: forged, oversized and garbage artifacts are rejected", () => {
  const p = plan();
  for (const [why, text] of [
    ["not JSON", "<html>"], ["empty", ""], ["array", "[]"], ["null", "null"],
    ["oversized", J(art({ first_bytes: "x".repeat(9000) }))],
    ["extra key", J({ ...art(), status: "passed" })], ["missing key", J({ ...art(), reason: undefined })],
    ["wrong version", J(art({ v: 2 }))], ["bad source", J(art({ source: "shell" }))],
    ["started is a string", J(art({ started: "yes" }))],
    ["status out of range", J(art({ http_status: 999 }))], ["status not an integer", J(art({ http_status: 200.5 }))],
    ["port out of range", J(art({ host_port: 70000 }))], ["port as text", J(art({ host_port: "8080" }))],
    ["started without a status", J(art({ http_status: null }))], ["started without a port", J(art({ host_port: null }))],
    ["path traversal", J(art({ file: "../Dockerfile" }))], ["absolute path", J(art({ file: "/etc/Dockerfile" }))],
    ["deep path", J(art({ file: "a/b/Dockerfile" }))], ["dot folder", J(art({ file: "./Dockerfile" }))],
    ["source and file disagree", J(art({ source: "compose", file: "Dockerfile" }))],
    ["first bytes not text", J(art({ first_bytes: { html: 1 } }))],
  ]) assert.equal(validateContainer(text, p), null, why);
  assert.equal(validateContainer(J(art()), plan({ steps: [{ command: "make run" }] })), null, "a README-steps plan never takes it");
  assert.equal(validateContainer(J(art()), plan({ shield_block: true })), null);
});

test("artifact file: size cap before parsing, missing file is null", () => {
  const d = mkdtempSync(join(tmpdir(), "p14-art-"));
  try {
    writeFileSync(join(d, "ok.json"), J(art()));
    writeFileSync(join(d, "big.json"), " ".repeat(9000) + J(art()));
    assert.equal(containerArtifact(join(d, "ok.json"), plan()).host_port, 49153);
    assert.equal(containerArtifact(join(d, "big.json"), plan()), null);
    assert.equal(containerArtifact(join(d, "none.json"), plan()), null);
    assert.equal(containerArtifact(undefined, plan()), null);
    // P15: pinned like cs-result; a forged or swapped file, an empty pin or a non-hex pin is no artifact.
    const want = createHash("sha256").update(readFileSync(join(d, "ok.json"))).digest("hex");
    assert.equal(containerArtifact(join(d, "ok.json"), plan(), want).host_port, 49153);
    assert.equal(containerArtifact(join(d, "ok.json"), plan(), "b".repeat(64)), null);
    assert.equal(containerArtifact(join(d, "ok.json"), plan(), ""), null);
    assert.equal(containerArtifact(join(d, "ok.json"), plan(), want.toUpperCase()), null);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("pinned artifacts: read only when the sha256 matches the job output", () => {
  const d = mkdtempSync(join(tmpdir(), "p14-pin-"));
  try {
    const f = join(d, "plan.json");
    writeFileSync(f, J(plan()));
    const h = createHash("sha256").update(readFileSync(f)).digest("hex");
    assert.equal(pinnedJson(f, h).name, "demo-app");
    assert.equal(pinnedJson(f, "0".repeat(64)), null, "replaced artifact");
    assert.equal(pinnedJson(f, ""), null, "pin missing in the workflow = not trusted");
    assert.equal(pinnedJson(f, "not-a-hash"), null);
    assert.equal(pinnedJson(f, undefined).name, "demo-app", "local use without the workflow");
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("compose: anything that reaches the host is refused", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "p14-root-")));
  try {
    const svc = (s) => ({ services: { web: { image: "nginx", ...s } } });
    assert.deepEqual(composeProblems(svc({ ports: [{ target: 80 }], volumes: [{ type: "bind", source: join(root, "data") }] }), root), []);
    assert.deepEqual(composeProblems({ services: { web: { build: { context: root, dockerfile: "Dockerfile" } }, db: { image: "postgres" } } }, root), []);
    for (const [why, cfg] of [
      ["privileged", svc({ privileged: true })], ["cap_add", svc({ cap_add: ["SYS_ADMIN"] })],
      ["host network", svc({ network_mode: "host" })], ["host pid", svc({ pid: "host" })],
      ["host bind", svc({ volumes: [{ type: "bind", source: "/etc" }] })],
      ["docker socket", svc({ volumes: [{ type: "bind", source: "/var/run/docker.sock" }] })],
      ["env_file outside", svc({ env_file: [{ path: "/home/runner/.env" }] })],
      ["build context outside", svc({ build: { context: "/" } })],
      ["dockerfile outside", svc({ build: { context: root, dockerfile: "/etc/passwd" } })],
      ["build secret", svc({ build: { context: root, secrets: ["k"] } })],
      ["top secret from host file", { services: { web: { image: "x" } }, secrets: { k: { file: "/etc/shadow" } } }],
      ["nothing", {}],
    ]) assert.ok(composeProblems(cfg, root).length, why);
    mkdirSync(join(root, "app"));
    symlinkSync("/etc", join(root, "app", "escape"));
    assert.deepEqual(outsideLinks(root), ["app/escape"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("P15 compose allowlist: provider, models, include, extends and host access are refused as 'compose uses <key>'", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "p15-root-")));
  try {
    // A normal web + db file exactly as `docker compose config --format json` prints it: still allowed.
    const ok = {
      name: "cs",
      services: {
        web: { build: { context: root, dockerfile: "Dockerfile" }, command: null, entrypoint: null, depends_on: { db: { condition: "service_started", required: true } },
          environment: { DB: "db" }, networks: { default: null }, ports: [{ mode: "ingress", target: 80, published: "8080", protocol: "tcp" }],
          volumes: [{ type: "bind", source: join(root, "static"), target: "/srv", read_only: true, bind: {} }], restart: "unless-stopped" },
        db: { image: "postgres:16", command: null, entrypoint: null, networks: { default: null }, healthcheck: { test: ["CMD", "pg_isready"] },
          volumes: [{ type: "volume", source: "data", target: "/var/lib/postgresql/data", volume: {} }] },
      },
      networks: { default: { name: "cs_default", ipam: {} } },
      volumes: { data: { name: "cs_data" } },
    };
    assert.deepEqual(composeProblems(ok, root), []);
    const svc = (s) => ({ services: { web: { image: "nginx", ...s } } });
    for (const [key, cfg] of [
      ["provider", svc({ provider: { type: "sh", options: {} } })],
      ["models", svc({ models: { m: null } })],
      ["models", { services: { web: { image: "x" } }, models: { m: { model: "ai/x" } } }],
      ["include", { services: { web: { image: "x" } }, include: [{ path: ["../o.yml"] }] }],
      ["extends", svc({ extends: { file: "/etc/c.yml", service: "a" } })],
      ["privileged", svc({ privileged: true })],
      ["network_mode", svc({ network_mode: "host" })],
      ["develop", svc({ develop: { watch: [] } })],
      ["secrets", { services: { web: { image: "x" } }, secrets: { k: { file: "/etc/shadow" } } }],
    ]) assert.ok(composeProblems(cfg, root).includes(`compose uses ${key}`), key);
    assert.ok(composeProblems(svc({ volumes: [{ type: "bind", source: "/home/runner", target: "/h" }] }), root).some((r) => /outside the repository/.test(r)));
    assert.ok(composeProblems({ ...ok, networks: { n: { driver: "host" } } }, root).length);
    assert.ok(composeProblems({ ...ok, volumes: { d: { driver_opts: { device: "/" } } } }, root).length);
    assert.ok(composeProblems({ ...ok, networks: { n: { external: true } } }, root).length);
    assert.deepEqual(composeProblems({ ...ok, "x-note": 1 }, root), []);
    // Raw text: the four keys are refused before `config` ever runs.
    for (const text of ["services:\n  x:\n    provider:\n      type: sh\n", "models:\n  m:\n    model: ai/x\n",
      "include:\n  - other.yml\n", "services:\n  web:\n    extends: {service: b}\n", '{"services":{"x":{"provider":{"type":"sh"}}}}'])
      assert.ok(RAW_KEYS.test(text), text);
    assert.ok(!RAW_KEYS.test("services:\n  web:\n    image: nginx\n    environment:\n      MODEL_PROVIDER: x\n"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("compose raw text: file-reading keys outside the repository are refused before `config` reads them", () => {
  assert.deepEqual(rawComposeProblems("services:\n  web:\n    build: .\n    env_file: .env\n    ports:\n      - \"8080:80\"\n"), []);
  for (const text of [
    "services:\n  web:\n    env_file: /home/runner/.env\n",
    "services:\n  web:\n    env_file:\n      - ok.env\n      - ~/.ssh/id_rsa\n",
    "services:\n  web:\n    env_file: [\"$HOME/.env\"]\n",
    "include:\n  - ../other/compose.yml\n",
    "services:\n  web:\n    extends:\n      file: /etc/compose.yml\n",
    "services:\n  web:\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n",
  ]) assert.ok(rawComposeProblems(text).length, text);
});

test("port parsing: docker port lines and compose ps JSON", () => {
  assert.deepEqual(parseDockerPort("80/tcp -> 127.0.0.1:49153\n8080/tcp -> 127.0.0.1:49154\n53/udp -> 127.0.0.1:1\n"), [49153, 49154]);
  assert.deepEqual(parseComposePs('{"Publishers":[{"PublishedPort":49160,"Protocol":"tcp"},{"PublishedPort":0}]}\n{"Publishers":null}'), [49160]);
  assert.deepEqual(parseComposePs('[{"Publishers":[{"PublishedPort":5000,"Protocol":"tcp"}]}]'), [5000]);
  assert.deepEqual(parseComposePs("garbage"), []);
});

test("card: a started container becomes one inferred server step the worker judges started_inferred", () => {
  const p = plan();
  const body = buildFinal(p, null, {}, null, validateContainer(J(art({ source: "compose", file: "docker-compose.yml" })), p));
  assert.equal(body.status, "passed");
  assert.equal(body.error, null);
  assert.equal(body.inferred.from, "docker-compose.yml");
  assert.equal(body.runner_notes[0], "started from its compose file");
  assert.equal(body.steps.length, 1);
  assert.equal(body.steps[0].ready_url_hit, "http://127.0.0.1:49153/");
  assert.equal(verdictOf(body).outcome, "started_inferred");
  const df = buildFinal(p, null, {}, null, validateContainer(J(art()), p));
  assert.equal(df.runner_notes[0], "started from its Dockerfile");
});

test("card: a container that did not start keeps the honest no-quickstart card with the reason", () => {
  const p = plan();
  const c = validateContainer(J(art({ started: false, http_status: null, host_port: null, first_bytes: "", reason: "docker build failed: step 3" })), p);
  const body = buildFinal(p, null, {}, null, c);
  assert.equal(body.status, "no_quickstart");
  assert.match(body.error, /standard start also failed \(docker build failed: step 3\)/);
  assert.equal(body.inferred.from, "Dockerfile");
  assert.ok(body.runner_notes.includes("its Dockerfile did not start: docker build failed: step 3"));
  assert.notEqual(verdictOf(body).outcome, "started_inferred");
  const http500 = buildFinal(p, null, {}, null, validateContainer(J(art({ started: true, http_status: 500 })), p));
  assert.equal(http500.status, "no_quickstart", "a 5xx answer is not started");
  assert.equal(buildFinal(p, null, {}, null, null).status, "no_quickstart", "no artifact: card unchanged");
});

test("S2 card: a safety refusal is grey (incomplete), never the red no-quickstart", () => {
  const p = plan();
  const c = validateContainer(J(art({ source: "compose", file: "docker-compose.yml", started: false, http_status: null, host_port: null, first_bytes: "", reason: "compose uses provider, not run for safety" })), p);
  const body = buildFinal(p, null, {}, null, c);
  assert.equal(body.status, "incomplete");
  assert.match(body.error, /^not verified: .*not run for safety/);
  assert.notEqual(body.status, "no_quickstart");
  const v = verdictOf(body);
  assert.equal(v.outcome, "not_verified");
  assert.equal(v.started_cold, "unknown");
  assert.equal(v.proof, null);
  assert.match(v.reason, /^Not verified: .*not run for safety/);
  assert.doesNotMatch(v.reason, /standard start also failed/);
  const g = galleryCounts([v]);
  assert.equal(g.no_quickstart, 0);
  assert.equal(g.not_verified, 1);
});

test("S2 card: the plan-level safety refusal (no container step) is not_verified too", () => {
  const body = buildFinal(plan({ inferred: { from: "docker-compose.yml", reason: "compose uses provider, not run for safety" } }), null, {}, null, null);
  assert.equal(body.status, "incomplete");
  const v = verdictOf(body);
  assert.equal(v.outcome, "not_verified");
  assert.equal(galleryCounts([v]).no_quickstart, 0);
});

const YML = readFileSync(new URL("../.github/workflows/coldstart-run.yml", import.meta.url), "utf8");
const job = YML.slice(YML.indexOf("\n  container:\n"));

test("workflow: the container job holds nothing worth stealing", () => {
  assert.ok(YML.indexOf("\n  container:\n") > YML.indexOf("\n  publish:\n"), "after publish, so the execute..publish slice check stays valid");
  assert.match(job, /\n    permissions: \{\}\n/);
  for (const bad of ["secrets.", "id-token", "github.token", "GITHUB_TOKEN", "HMAC", "contents:", "setup-node", "cache"])
    assert.ok(!job.includes(bad), `container job mentions ${bad}`);
  assert.match(job, /persist-credentials: false/);
  assert.match(job, /\n    timeout-minutes: \d\n/);
  assert.match(job, /container\.mjs[^\n]*\n|timeout-minutes: 7\n\s+run: node bundle\/runner\/container\.mjs/);
  assert.match(job, /sha256sum -c/);
  // P15: its only output is the sha256 pin of its own artifact, which publish checks.
  assert.match(job, /\n    outputs:\n      container_sha256: \$\{\{ steps\.pin\.outputs\.container_sha256 \}\}\n    steps:/);
  assert.equal((job.match(/^    outputs:/gm) || []).length, 1);
  assert.match(YML, /CONTAINER_SHA256: \$\{\{ needs\.container\.outputs\.container_sha256 \}\}/);
});

test("workflow: publish waits for the container job and pins plan and result", () => {
  const pub = YML.slice(YML.indexOf("\n  publish:\n"), YML.indexOf("\n  container:\n"));
  assert.match(pub, /needs: \[extract, execute, container\]/);
  assert.match(pub, /PLAN_SHA256: \$\{\{ needs\.extract\.outputs\.plan_sha256 \}\}/);
  assert.match(pub, /RESULT_SHA256: \$\{\{ needs\.execute\.outputs\.result_sha256 \}\}/);
  assert.match(pub, /container\/container\.json/);
  for (const f of ["coldstart-run.yml", "test.yml"])
    assert.ok(!/^\s*cache:/m.test(readFileSync(new URL(`../.github/workflows/${f}`, import.meta.url), "utf8")), `${f}: no shared Actions cache`);
});

test("workflow: setup actions with default-on caches have them off (a root job could poison a shared cache)", () => {
  if (/setup-uv@/.test(YML)) assert.match(YML, /setup-uv@[^\n]*\n\s+with:\n(\s+[\w-]+: [^\n]*\n)*?\s+enable-cache: false/);
  if (/setup-bun@/.test(YML)) assert.match(YML, /setup-bun@[^\n]*\n\s+with:\n(\s+[\w-]+: [^\n]*\n)*?\s+no-cache: true/);
});

test("S2: an escaped key (\"\\x65nv_file\") is refused on the raw text; plain keys are not", () => {
  assert.ok(rawComposeProblems('services:\n  a:\n    image: x\n    "\\x65nv_file": /etc/hosts\n').length);
  assert.ok(rawComposeProblems("services:\n  a:\n    image: x\n    '\\u0069nclude': y\n").length);
  assert.deepEqual(rawComposeProblems('services:\n  a:\n    image: x\n    command: "echo \\x41"\n'), []);
});

test("S2: a network or volume `name` must be the project's own cs_* name (network `host` is an existing host object)", () => {
  const svc = { a: { image: "x" } };
  assert.ok(composeProblems({ services: svc, networks: { default: { name: "host", ipam: {} } } }, "/r").length);
  assert.ok(composeProblems({ services: svc, networks: { default: { name: "bridge" } } }, "/r").length);
  assert.ok(composeProblems({ services: svc, volumes: { d: { name: "hostvol" } } }, "/r").length);
  assert.deepEqual(composeProblems({ services: svc, networks: { default: { name: "cs_default", ipam: {} } }, volumes: { d: { name: "cs_d" } } }, "/r"), []);
});

test("S2: the config call does not resolve env files (they stay paths composeProblems can check)", () => {
  assert.match(readFileSync(new URL("../runner/container.mjs", import.meta.url), "utf8"), /"config", "--format", "json", "--no-env-resolution"/);
});
