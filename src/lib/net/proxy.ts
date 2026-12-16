// src/lib/net/proxy.ts
// Trusted-proxy helpers shared by the client-IP derivation (rate-limit.ts) and
// the per-request cookie decisions (auth/cookies.ts, net/origins.ts). A leaf
// module: it imports nothing from the app.
//
// TRUST_PROXY is the number of trusted proxy hops in front of the app. "1" or
// "true" means one hop, a positive integer means that many, and anything else
// (unset, "", "0", "false", "off", "no", "disabled", garbage) means none.

/** Trusted proxy hop count from a TRUST_PROXY value; 0 means untrusted. */
export function parseTrustedHops(value: string | undefined): number {
  const flag = (value ?? '').trim().toLowerCase()
  if (flag === '1' || flag === 'true') return 1
  if (/^[1-9]\d{0,2}$/.test(flag)) return Number(flag)
  return 0
}

/**
 * The entry of a comma-separated forwarding header (X-Forwarded-For,
 * X-Forwarded-Proto, X-Forwarded-Host) that the outermost trusted proxy wrote:
 * with N hops, each trusted proxy appended what it saw, so the value is the
 * Nth entry from the right and everything left of it is client-supplied.
 * Null when no proxy is trusted or the header has fewer entries than hops (the
 * request skipped a proxy, so no entry is known to be proxy-written).
 */
export function trustedForwardedEntry(
  header: string | null | undefined,
  trustProxy: string | undefined,
): string | null {
  const hops = parseTrustedHops(trustProxy)
  if (hops === 0) return null
  const entries = (header ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  if (entries.length < hops) return null
  return entries[entries.length - hops]
}
