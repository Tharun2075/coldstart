// Gallery counts shown on the landing page. Run: node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { galleryCounts } from "../src/validate.ts";

test("gallery counts: started cold / failed cold / incomplete add up to total", () => {
  const c = galleryCounts([{ started_cold: "yes" }, { started_cold: "no" }, { started_cold: "yes" }, { started_cold: "incomplete" }, { started_cold: null }]);
  assert.deepEqual(c, { total: 5, started_cold: 2, failed_cold: 1, incomplete: 2 });
  assert.deepEqual(galleryCounts([]), { total: 0, started_cold: 0, failed_cold: 0, incomplete: 0 });
});
