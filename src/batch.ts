// Batch admission order: reserve the per-IP quota for every pasted URL FIRST, then do
// GitHub lookups (cached briefly). A refused batch costs zero GitHub API calls.

export async function admit<T>(urls: string[], reserve: (n: number) => Promise<{ ok: boolean; left: number }>,
                               check: (u: string) => Promise<T>) {
  const q = await reserve(urls.length);
  if (!q.ok) return { ok: false as const, left: q.left };
  return { ok: true as const, results: await Promise.all(urls.map(check)) };
}

/** Small per-isolate TTL memo for repo lookups (Cache API is a no-op on workers.dev). */
export function memo<T>(fn: (k: string) => Promise<T>, ttlMs: number, keep: (v: T) => boolean, now = () => Date.now()) {
  const m = new Map<string, { at: number; v: T }>();
  return async (k: string) => {
    const hit = m.get(k);
    if (hit && now() - hit.at < ttlMs) return hit.v;
    const v = await fn(k);
    if (keep(v)) { if (m.size > 500) m.clear(); m.set(k, { at: now(), v }); }
    return v;
  };
}
