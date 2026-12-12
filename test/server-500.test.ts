// P9 regression: an app whose server always answers HTTP 500 is reported as "server answered HTTP 500 at <url>",
// grey (Not decided), never as our step time limit and never red.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { probe } from "../runner/execute.mjs";
import { buildFinal, probed, serverError } from "../runner/publish.mjs";
import { verdictOf } from "../src/validate.ts";

test("a server that always answers HTTP 500: probe records it, the card says HTTP 500, verdict is grey", async () => {
  const srv = createServer((_q, r) => { r.statusCode = 500; r.end("boom"); });
  await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", () => ok()));
  const url = `http://127.0.0.1:${(srv.address() as any).port}/`;
  try {
    const seen: any = {};
    assert.equal(await probe([url], seen), null); // 5xx is not "ready"
    assert.deepEqual(seen.error, { url, status: 500 });

    const plan = { name: "app", steps: [{ title: "Start", command: "npm start", kind: "server", ready_url: url }] };
    const result = { steps: [{ status: "failed", exit_code: null, http_status: 500, ready_url_hit: url,
      log_tail: `[coldstart] server answered HTTP 500 at ${url}\nboom` }] };
    const fin: any = buildFinal(plan, result);
    assert.equal(fin.status, "failed");
    assert.equal(fin.steps[0].http_status, 500);
    assert.equal(fin.steps[0].ready_url_hit, url);
    assert.equal(fin.first_failure.blame, "environment");
    assert.match(fin.first_failure.blame_reason ?? fin.first_failure.reason ?? JSON.stringify(fin.first_failure), /HTTP 500/);
    assert.doesNotMatch(JSON.stringify(fin.first_failure), /time limit|120-second/);

    const v: any = verdictOf({ status: "failed", steps: fin.steps, first_failure: fin.first_failure, repo: { owner: "a", name: "b" } });
    assert.equal(v.outcome, "not_verified");
    assert.equal(v.started_cold, "unknown");
    assert.equal(v.reason, `server answered HTTP 500 at ${url}: the app started but errored; not proven to be the README's fault`);
  } finally { srv.close(); }
});

test("a 500 on the planned URL with no probe record is not trusted (no http_status kept)", () => {
  const plan = { steps: [{ title: "Start", command: "npm start", kind: "server", ready_url: "http://localhost:3000/" }] };
  const fin: any = buildFinal(plan, { steps: [{ status: "failed", http_status: 500, ready_url_hit: "http://evil.example/" }] });
  assert.equal(fin.steps[0].http_status, null);
});

test("a 500 on the port the server log named (planned 5173, Next.js on 3000) keeps its HTTP code; off-loopback never does", () => {
  const p = { kind: "server", ready_url: "http://127.0.0.1:5173/" };
  assert.equal(serverError(p, { http_status: 500, ready_url_hit: "http://[::1]:3000/" }, "failed"), true);
  assert.equal(probed(p, { http_status: 200, ready_url_hit: "http://localhost:3000/" }), true);
  assert.equal(probed(p, { http_status: 200, ready_url_hit: "http://evil.example:3000/" }), false);
  assert.equal(probed(p, { http_status: 200, ready_url_hit: "http://127.0.0.1:3000/admin" }), false);
});
