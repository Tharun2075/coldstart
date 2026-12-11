// Callback auth: HMAC on final, audience -> allowed events. (Run-id binding: see validate.test.ts finalBindingError.)
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { allowedEvents, verifyHmacParts } from "../src/auth.ts";
import { finalBindingError } from "../src/validate.ts";

const sign = (secret: string, ts: string, raw: string) => "v1=" + createHmac("sha256", secret).update(`${ts}.${raw}`).digest("hex");

test("final callback HMAC: good signature passes; wrong secret, tampered body, old timestamp fail", async () => {
  const now = 1_800_000_000, ts = String(now), raw = '{"job_id":"j1"}';
  assert.equal(await verifyHmacParts("s3cret", ts, sign("s3cret", ts, raw), raw, now), true);
  assert.equal(await verifyHmacParts("s3cret", ts, sign("other", ts, raw), raw, now), false);
  assert.equal(await verifyHmacParts("s3cret", ts, sign("s3cret", ts, raw), raw + " ", now), false);
  assert.equal(await verifyHmacParts("s3cret", ts, sign("s3cret", ts, raw), raw, now + 301), false);
  assert.equal(await verifyHmacParts("s3cret", ts, "v1=zz", raw, now), false);
  assert.equal(await verifyHmacParts(undefined, ts, sign("", ts, raw), raw, now), false);
});

test("exec token (aud coldstart-exec) may post step events but never 'running'", () => {
  assert.deepEqual(allowedEvents("coldstart-exec"), ["step"]);
  assert.ok(!allowedEvents(["coldstart-exec"]).includes("running"));
  assert.deepEqual(allowedEvents("coldstart"), ["running"]);
  assert.deepEqual(allowedEvents("someone-else"), []);
});

test("final from a different run id than the recorded one is rejected", () => {
  const sha = "a".repeat(40);
  assert.notEqual(finalBindingError("111", sha, { run_id: "222", source_sha: sha }), null);
  assert.equal(finalBindingError("111", sha, { run_id: "111", source_sha: sha }), null);
});
