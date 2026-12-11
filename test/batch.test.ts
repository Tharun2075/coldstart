import { test } from "node:test";
import assert from "node:assert/strict";
import { admit, memo } from "../src/batch.ts";

test("batch admission checks the per-IP limit before any GitHub lookup", async () => {
  let lookups = 0;
  const r = await admit(["u1", "u2", "u3"], async () => ({ ok: false, left: 1 }), async () => { lookups++; return 1; });
  assert.equal(r.ok, false); assert.equal(lookups, 0);
  const ok = await admit(["u1", "u2"], async (n) => ({ ok: n <= 12, left: 12 - n }), async (u) => { lookups++; return u; });
  assert.equal(ok.ok, true); assert.equal(lookups, 2);
});

test("repo lookups are cached briefly, and only definite answers are kept", async () => {
  let calls = 0, t = 0;
  const f = memo(async (k) => { calls++; return k === "flaky" ? { ok: false, status: 502 } : { ok: true }; }, 1000, (v: any) => v.ok, () => t);
  await f("a"); await f("a"); assert.equal(calls, 1);
  t = 1500; await f("a"); assert.equal(calls, 2);       // expired
  await f("flaky"); await f("flaky"); assert.equal(calls, 4); // errors are not cached
});
