// P12: every job gets a private venv first, so a bare `pip install` never writes to the shared Python.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_VENV, DEFAULT_VENV_CMD, carriedVenv } from "../runner/execute.mjs";

test("default venv lives in the job user's home and keeps system packages", () => {
  assert.match(DEFAULT_VENV, /^\/home\/coldstart\//);
  assert.match(DEFAULT_VENV_CMD, /python3 -m venv --system-site-packages /);
  assert.ok(DEFAULT_VENV_CMD.includes(`${DEFAULT_VENV}/bin/python -m pip --version`));
  assert.equal(carriedVenv(`x\n__CS_VENV__=${DEFAULT_VENV}\n`), DEFAULT_VENV);
});
