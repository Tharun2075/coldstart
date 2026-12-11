// Unit tests for repository URL validation. Run: node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRepoUrl } from "../src/validate.ts";

test("repo URL: plain public GitHub URLs are accepted", () => {
  assert.deepEqual(parseRepoUrl("https://github.com/vercel/serve"), ["vercel", "serve"]);
  assert.deepEqual(parseRepoUrl("  https://github.com/vercel/serve/  "), ["vercel", "serve"]);
  assert.deepEqual(parseRepoUrl("https://github.com/a-b/c.d_e.git"), ["a-b", "c.d_e"]);
});

test("repo URL: other hosts, schemes, paths and tricks are refused", () => {
  for (const bad of [
    "http://github.com/vercel/serve",
    "https://gitlab.com/vercel/serve",
    "https://github.com.evil.io/vercel/serve",
    "https://user@github.com/vercel/serve",
    "https://github.com/vercel",
    "https://github.com/vercel/serve/tree/main",
    "https://github.com/vercel/serve?x=1",
    "https://github.com/-bad/serve",
    "https://github.com/vercel/..",
    "https://github.com/vercel/.",
    "https://github.com/vercel/serve\n/x",
    "git@github.com:vercel/serve.git",
    "", null, undefined, 42, {},
  ]) assert.equal(parseRepoUrl(bad), null, String(bad));
});
