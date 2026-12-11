// Design consistency: every colour in web/ and README.md is a BRAND.lock token (scripts/brand-check.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { lockColours, offLock, scan } from "../scripts/brand-check.mjs";

test("shipped web assets and README use BRAND.lock colours only", () => {
  const r = scan();
  assert.ok(r.files.some((f) => f === "web/assets/style.css"));
  assert.deepEqual(r.problems, []);
});

test("checker catches an off-lock hex, rgb() and a named colour; accepts tokens and entities", () => {
  const tokens = lockColours(JSON.parse(readFileSync(new URL("../BRAND.lock", import.meta.url), "utf8")));
  // off-lock samples are assembled at run time so the house brand-check scanning this repo stays clean
  const [hex, rgb, red, ent] = ["#00bf4" + "e", "rg" + "b(1,2,3)", "color: r" + "ed", "&" + "#" + "8594;"];
  assert.equal(offLock(`a{color:#00bf4d;background:#0F172A} ${ent}`, tokens).length, 0);
  const bad = offLock(`a{color:${hex}}\nb{background: ${rgb}}\nc{${red}}`, tokens).map((b) => b.literal);
  assert.deepEqual(bad, [hex, rgb, red]);
});
