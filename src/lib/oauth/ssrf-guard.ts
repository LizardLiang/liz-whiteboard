// src/lib/oauth/ssrf-guard.ts
// SSRF guard for outbound fetches to caller-supplied origins.
//
// WHY THIS EXISTS (mcp-oauth-open-cimd, 2026-08-19): CIMD resolution used to
// fetch only claude.ai/claude.com, so the origin allowlist WAS the SSRF
// control. Open resolution removed that — src/lib/oauth/cimd.ts now fetches
// whatever https origin a client names in its client_id — so the control has
// to be explicit. MCP spec 2026-07-28 lists SSRF protection as a hard
// requirement for any AS that fetches client metadata.
//
// TECHNIQUE: one DNS lookup, an IP-range denylist on every answer, and the
// fetch connects only to the addresses that passed (./pinned-fetch), so the
// name is never looked up a second time.
//
// REACHABILITY: the CIMD fetch is reachable only after a logged-in session
// (/authorize) or proof of a known client (/token: a live auth code or
// refresh token already bound to that client_id). Anonymous requests cannot
// trigger it.
//
// This module performs DNS only. It never opens a connection.

import { isIP } from 'node:net'
import { lookup } from 'node:dns/promises'
import { getCimdTestOrigins } from './cimd-origins'
import { ipv4ToInt } from '@/lib/net/ipv4'
import { ipv6ToBytes } from '@/lib/net/ipv6'

/**
 * Hostname suffixes that never resolve to a public host. Blocked before DNS
 * so a split-horizon resolver can't answer for them.
 */
const BLOCKED_SUFFIXES = ['.local', '.internal', '.localhost', '.home.arpa']

/** Bare hostnames with no dot (e.g. `db`, `redis`) — container/LAN names. */
function isBareHostname(hostname: string): boolean {
  return !hostname.includes('.')
}

/** CIDR ranges that must never be fetched. */
const BLOCKED_V4_RANGES: Array<{ base: string; bits: number; label: string }> =
  [
    { base: '0.0.0.0', bits: 8, label: 'this-network' },
    { base: '10.0.0.0', bits: 8, label: 'private' },
    { base: '100.64.0.0', bits: 10, label: 'carrier-grade NAT' },
    { base: '127.0.0.0', bits: 8, label: 'loopback' },
    { base: '169.254.0.0', bits: 16, label: 'link-local' },
    { base: '172.16.0.0', bits: 12, label: 'private' },
    { base: '192.0.0.0', bits: 24, label: 'IETF protocol assignments' },
    { base: '192.168.0.0', bits: 16, label: 'private' },
    { base: '198.18.0.0', bits: 15, label: 'benchmarking' },
    { base: '224.0.0.0', bits: 4, label: 'multicast' },
    { base: '240.0.0.0', bits: 4, label: 'reserved' },
  ]

function blockedV4Reason(ip: string): string | null {
  const value = ipv4ToInt(ip)
  if (value === null) return 'unparsable IPv4 address'
  for (const range of BLOCKED_V4_RANGES) {
    const base = ipv4ToInt(range.base)
    if (base === null) continue
    // >>> 0 keeps the mask unsigned; a /0 shift would be a no-op in JS.
    const mask = range.bits === 0 ? 0 : (0xffffffff << (32 - range.bits)) >>> 0
    if ((value & mask) >>> 0 === (base & mask) >>> 0) return range.label
  }
  return null
}

function blockedV6Reason(ip: string): string | null {
  const bytes = ipv6ToBytes(ip)
  if (!bytes) return 'unparsable IPv6 address'

  // IPv4-mapped (::ffff:a.b.c.d) and NAT64 (64:ff9b::a.b.c.d) both embed a v4
  // address in the last four bytes — the v4 denylist is the real check.
  const isV4Mapped =
    bytes.slice(0, 10).every((b) => b === 0) &&
    bytes[10] === 0xff &&
    bytes[11] === 0xff
  const isNat64 =
    bytes[0] === 0x00 &&
    bytes[1] === 0x64 &&
    bytes[2] === 0xff &&
    bytes[3] === 0x9b
  if (isV4Mapped || isNat64) {
    const embedded = `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`
    const reason = blockedV4Reason(embedded)
    return reason === null ? null : `IPv4-in-IPv6 ${reason}`
  }

  // 6to4 (2002::/16) carries its IPv4 address in bytes 2 to 5.
  if (bytes[0] === 0x20 && bytes[1] === 0x02) {
    const reason = blockedV4Reason(bytes.slice(2, 6).join('.'))
    return reason === null ? null : `IPv4-in-IPv6 ${reason}`
  }

  if (bytes.every((b) => b === 0)) return 'unspecified'
  if (bytes.slice(0, 15).every((b) => b === 0) && bytes[15] === 1)
    return 'loopback'
  // ::a.b.c.d, deprecated and never a public host.
  if (bytes.slice(0, 12).every((b) => b === 0)) return 'IPv4-compatible'
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0) return 'site-local'
  if ((bytes[0] & 0xfe) === 0xfc) return 'unique-local'
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return 'link-local'
  if (bytes[0] === 0xff) return 'multicast'

  return null
}

/** Whether a resolved address is in a range we refuse to fetch. */
export function blockedAddressReason(address: string): string | null {
  const family = isIP(address)
  if (family === 4) return blockedV4Reason(address)
  if (family === 6) return blockedV6Reason(address)
  return 'not an IP address'
}

export interface HostCheckResult {
  allowed: boolean
  /** Human-readable refusal reason; null when allowed. */
  reason: string | null
  /** The lookup gave no answer, which says nothing about the host. */
  temporary?: boolean
  /**
   * The addresses that passed; the connection goes to these. Absent for a
   * CIMD_TEST_ORIGINS entry, whose name is resolved by the fetch.
   */
  addresses?: Array<{ address: string; family: number }>
}

/**
 * Decide whether `hostname` may be fetched.
 *
 * `origin` is the full origin the hostname came from, used only to honour the
 * CIMD_TEST_ORIGINS exemption (non-production only — see cimd-origins.ts).
 */
export async function checkPublicHost(
  hostname: string,
  origin: string,
): Promise<HostCheckResult> {
  if (getCimdTestOrigins().includes(origin)) {
    return { allowed: true, reason: null }
  }

  // An IP literal as a client_id host is never a legitimate CIMD publisher and
  // sidesteps the DNS check entirely — refuse both families outright.
  if (isIP(hostname) !== 0) {
    return { allowed: false, reason: 'client_id host is an IP literal' }
  }

  const lower = hostname.toLowerCase()
  if (isBareHostname(lower)) {
    return { allowed: false, reason: 'client_id host has no public suffix' }
  }
  for (const suffix of BLOCKED_SUFFIXES) {
    if (lower.endsWith(suffix)) {
      return { allowed: false, reason: `client_id host ends in ${suffix}` }
    }
  }

  let addresses: Array<{ address: string; family: number }>
  try {
    addresses = await lookup(lower, { all: true })
  } catch {
    return { allowed: false, reason: 'DNS lookup failed', temporary: true }
  }

  if (addresses.length === 0) {
    return {
      allowed: false,
      reason: 'DNS returned no addresses',
      temporary: true,
    }
  }

  // ANY blocked address disqualifies the host. A host that answers with both
  // a public and a private record is exactly the split-horizon case this
  // guard exists to stop — the public record must not launder the private one.
  for (const { address } of addresses) {
    const reason = blockedAddressReason(address)
    if (reason !== null) {
      return { allowed: false, reason: `resolves to ${reason} address` }
    }
  }

  return { allowed: true, reason: null, addresses }
}
