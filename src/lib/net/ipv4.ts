// src/lib/net/ipv4.ts
// Dotted-quad IPv4 parsing shared by the SSRF guard and the rate limiter.
// A leaf module: it imports nothing from the app.

/** The address as a 32-bit unsigned number, or null when it is not a.b.c.d. */
export function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const octet = Number(part)
    if (octet > 255) return null
    value = value * 256 + octet
  }
  return value
}
