// Pure callback-auth helpers (no Workers imports) so unit tests can exercise them directly.

/** Events each OIDC audience may post: trusted extract job -> "running"; execute job -> "step". */
export function allowedEvents(aud: unknown): string[] {
  const a = Array.isArray(aud) ? aud : [aud];
  return a.includes("coldstart") ? ["running"] : a.includes("coldstart-exec") ? ["step"] : [];
}

/** Verify the final callback: v1=hex(HMAC-SHA256(secret, `${ts}.${raw}`)), ts within 300 s. */
export async function verifyHmacParts(secret: string | undefined, ts: string, sig: string, raw: string, nowSec = Date.now() / 1000) {
  if (!secret) return false;
  if (!/^\d{9,11}$/.test(ts) || Math.abs(nowSec - Number(ts)) > 300) return false;
  const m = /^v1=([0-9a-f]{64})$/.exec(sig);
  if (!m) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const bytes = new Uint8Array(m[1].match(/../g)!.map((h) => parseInt(h, 16)));
  return crypto.subtle.verify("HMAC", key, bytes, new TextEncoder().encode(`${ts}.${raw}`)); // constant time
}
