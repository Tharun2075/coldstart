// P9 throwaway databases: when the README or .env.example names Postgres, MongoDB, MySQL or Redis, the execute job
// starts that service container (GitHub Actions `services:`) and the README steps get the usual connection variables.
// Only localhost values are exported; API keys and other secrets are never invented.

export const SERVICES = {
  postgres: { label: "Postgres", image: "postgres:16", port: 5432,
    re: /\b(postgres(ql)?|psql|pg_dump)\b/i, url: "postgresql://postgres:postgres@127.0.0.1:5432/app" },
  mongo: { label: "MongoDB", image: "mongo:7", port: 27017,
    re: /\b(mongo(db|ose)?|mongosh)\b/i, url: "mongodb://127.0.0.1:27017/app" },
  mysql: { label: "MySQL", image: "mysql:8", port: 3306,
    re: /\b(mysql|mariadb)\b/i, url: "mysql://root:mysql@127.0.0.1:3306/app" },
  redis: { label: "Redis", image: "redis:7", port: 6379,
    re: /\bredis\b/i, url: "redis://127.0.0.1:6379" },
};
const SCHEME = { postgres: /^postgres(ql)?:/i, mongo: /^mongodb(\+srv)?:/i, mysql: /^(mysql|mariadb)\d?:/i, redis: /^rediss?:/i };
/** .env.example paths we read (root and the usual backend folders). */
export const ENV_EXAMPLES = [".env.example", ".env.sample", ".env.template", "server/.env.example", "backend/.env.example", "api/.env.example"];

/** KEY=value lines of an .env example (comments, export prefix and quotes removed). */
export function parseEnv(text) {
  const out = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]{0,63})\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    let v = m[2].replace(/\s+#.*$/, "");
    if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1);
    out.push([m[1], v]);
  }
  return out;
}

/** Which databases the README or an .env example names; [] when none. */
export function detectServices(readme, envText = "") {
  const env = parseEnv(envText);
  return Object.entries(SERVICES).filter(([k, s]) => s.re.test(String(readme ?? "")) || s.re.test(String(envText ?? ""))
    || env.some(([, v]) => SCHEME[k].test(v))).map(([k]) => k);
}

const LOCAL = /^[a-z][a-z0-9+.-]*:\/\/([^/@\s]*@)?(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?(\/|$)|^(localhost|127\.0\.0\.1)(:\d+)?$/i;
/** NAME=value strings for the README steps: our service URLs, plus .env example names that point at localhost
 *  (a database URL there is pointed at our container, since its user and password are not ours). */
export function serviceEnv(dbs, envText = "") {
  const on = new Set(dbs);
  const env = new Map();
  const sql = on.has("postgres") ? "postgres" : on.has("mysql") ? "mysql" : null;
  if (sql) env.set("DATABASE_URL", SERVICES[sql].url);
  if (on.has("mongo")) for (const n of ["MONGO_URI", "MONGODB_URI", "MONGO_URL", "MONGODB_URL"]) env.set(n, SERVICES.mongo.url);
  if (on.has("redis")) env.set("REDIS_URL", SERVICES.redis.url);
  for (const [n, v] of parseEnv(envText)) {
    if (env.has(n) || !v || v.length > 300 || /[\0\n]/.test(v) || !LOCAL.test(v)) continue;
    const db = Object.keys(SCHEME).find((k) => SCHEME[k].test(v));
    if (db && !on.has(db)) continue;
    env.set(n, db ? SERVICES[db].url : v);
  }
  return [...env].slice(0, 40).map(([n, v]) => `${n}=${v}`);
}

/** Card line, e.g. "we started a throwaway Postgres and Redis the README names". */
export const serviceNote = (dbs, readme = "") => dbs.length
  ? `we started a throwaway ${dbs.map((k) => SERVICES[k].label).join(" and ")} the ${
    dbs.every((k) => SERVICES[k].re.test(String(readme))) ? "README" : "README or its .env example"} names` : null;

// P10: an .env value a reader must replace: empty, or a placeholder like your_key / xxx / <password> / changeme.
const PLACEHOLDER = /^$|^<[^>]*>$|<[^>]+>|^(?:your|my|enter|insert|add|put|replace)[_\- ]|^x{3,}$|^\*{3,}$|changeme|change_me|placeholder|^todo$|^null$|^none$|^\.\.\.$/i;
const NOT_SECRET = /^(?:PORT|HOST|HOSTNAME|NODE_ENV|ENV|DEBUG|LOG_LEVEL|TZ|FLASK_ENV|FLASK_APP|APP_ENV|BASE_URL|CLIENT_URL|FRONTEND_URL|PUBLIC_URL|VITE_API_URL|REACT_APP_API_URL|NEXT_PUBLIC_API_URL)$/i;
const SECRET_NAME = /KEY|SECRET|TOKEN|PASSWORD|PASS\b|CREDENTIAL|_URI$|_URL$|DSN/i;
/** Keys the app needs that nobody can fill for it: an .env example key (or a KEY=value line the README shows for a
 *  secret-like name) whose value is empty or a placeholder, and that serviceEnv does not fill with our throwaway
 *  database. A .env.example whose values are localhost DB URLs or real defaults gives []. */
export function secretsNeeded(envText = "", filled = [], readme = "") {
  const have = new Set(filled.map((s) => String(s).split("=")[0]));
  const out = new Set();
  const consider = (n, v, fromReadme) => {
    if (have.has(n) || NOT_SECRET.test(n) || !PLACEHOLDER.test(String(v).trim())) return;
    if (fromReadme && !SECRET_NAME.test(n)) return;
    out.add(n);
  };
  for (const [n, v] of parseEnv(envText)) consider(n, v, false);
  for (const [n, v] of parseEnv(readme)) consider(n, v, true);
  return [...out].slice(0, 12);
}
