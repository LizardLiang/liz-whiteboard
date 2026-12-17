// src/lib/net/ipv6.ts
// IPv6 text parsing shared by the SSRF guard and the trusted-proxy helpers
// (./proxy). A leaf module: it imports nothing from the app but ./ipv4.

import { ipv4ToInt } from './ipv4'

/**
 * An IPv6 address as a 128-bit number. Handles `::` compression and a trailing
 * dotted quad (`::ffff:127.0.0.1`); a zone (`%eth0`) is dropped. Null when the
 * text is not an IPv6 address.
 */
export function ipv6ToBigInt(text: string): bigint | null {
  let address = text.trim()
  const zone = address.indexOf('%')
  if (zone >= 0) address = address.slice(0, zone)
  const lastColon = address.lastIndexOf(':')
  if (lastColon < 0) return null
  let tail = 0n
  let groupsText = address
  if (address.slice(lastColon + 1).includes('.')) {
    const v4 = ipv4ToInt(address.slice(lastColon + 1))
    if (v4 === null) return null
    tail = BigInt(v4)
    groupsText = `${address.slice(0, lastColon + 1)}0:0`
  }
  const halves = groupsText.split('::')
  if (halves.length > 2) return null
  const toGroups = (part: string): Array<string> | null => {
    if (part === '') return []
    const groups = part.split(':')
    return groups.every((g) => /^[0-9a-fA-F]{1,4}$/.test(g)) ? groups : null
  }
  const head = toGroups(halves[0])
  const rest = halves.length === 2 ? toGroups(halves[1]) : []
  if (head === null || rest === null) return null
  const missing = 8 - head.length - rest.length
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null
  const groups = [...head, ...Array<string>(missing).fill('0'), ...rest]
  let value = 0n
  for (const group of groups)
    value = (value << 16n) | BigInt(parseInt(group, 16))
  return value | tail
}

/** An IPv6 address as its 16 bytes, or null when the text is not one. */
export function ipv6ToBytes(text: string): Uint8Array | null {
  const value = ipv6ToBigInt(text)
  if (value === null) return null
  const bytes = new Uint8Array(16)
  for (let i = 0; i < 16; i++) {
    bytes[i] = Number((value >> BigInt(8 * (15 - i))) & 0xffn)
  }
  return bytes
}
