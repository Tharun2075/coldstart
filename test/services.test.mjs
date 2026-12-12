// P9 throwaway databases: which services the README / .env.example name, and the variables the README steps get.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { detectServices, parseEnv, serviceEnv, serviceNote } from "../runner/services.mjs";

test("detects the databases a README or .env.example names, nothing otherwise", () => {
  assert.deepEqual(detectServices("Start MongoDB, then `npm start`."), ["mongo"]);
  assert.deepEqual(detectServices("Uses PostgreSQL and Redis for caching"), ["postgres", "redis"]);
  assert.deepEqual(detectServices("npm i && npm start", "DB_URL=mysql://root:pw@localhost:3306/x"), ["mysql"]);
  assert.deepEqual(detectServices("A static site. npm run dev", "PORT=3000\nOPENAI_API_KEY="), []);
  assert.deepEqual(detectServices("we use mongoose models"), ["mongo"]);
});

test("exports DATABASE_URL / MONGO_URI / REDIS_URL and localhost .env names, never an invented key", () => {
  const ex = "export PORT=5000\nMONGO_URI='mongodb://user:pw@localhost:27017/shop'\nJWT_SECRET=changeme\nOPENAI_API_KEY=\n"
    + "CLIENT_URL=http://localhost:5173 # vite\nCLOUD=https://api.example.com\nPG=postgres://x:y@localhost/z\n";
  const env = serviceEnv(["mongo"], ex);
  const m = Object.fromEntries(env.map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)]));
  assert.equal(m.MONGO_URI, "mongodb://127.0.0.1:27017/app");
  assert.equal(m.MONGODB_URI, "mongodb://127.0.0.1:27017/app");
  assert.equal(m.CLIENT_URL, "http://localhost:5173");
  for (const n of ["JWT_SECRET", "OPENAI_API_KEY", "CLOUD", "PORT", "PG", "DATABASE_URL", "REDIS_URL"]) assert.equal(m[n], undefined, n);
  const pg = Object.fromEntries(serviceEnv(["postgres", "redis"], "").map((e) => e.split(/=(.*)/s).slice(0, 2)));
  assert.equal(pg.DATABASE_URL, "postgresql://postgres:postgres@127.0.0.1:5432/app");
  assert.equal(pg.REDIS_URL, "redis://127.0.0.1:6379");
  assert.deepEqual(serviceEnv([], "A=1"), []);
  assert.deepEqual(parseEnv("# c\nA = \"b c\"\nbad line"), [["A", "b c"]]);
});

test("card note names the database and where we read it", () => {
  assert.equal(serviceNote(["postgres"], "Install PostgreSQL"), "we started a throwaway Postgres the README names");
  assert.equal(serviceNote(["mongo"], "npm start"), "we started a throwaway MongoDB the README or its .env example names");
  assert.equal(serviceNote([], ""), null);
});

test("workflow starts each service only when the plan names it (empty image = not started)", () => {
  const y = readFileSync(new URL("../.github/workflows/coldstart-run.yml", import.meta.url), "utf8");
  for (const [k, img] of [["postgres", "postgres:16"], ["mongo", "mongo:7"], ["mysql", "mysql:8"], ["redis", "redis:7"]])
    assert.ok(y.includes(`contains(needs.extract.outputs.services, '${k}') && '${img}' || ''`), k);
  assert.ok(y.includes("services: ${{ steps.plan.outputs.services }}"));
});
