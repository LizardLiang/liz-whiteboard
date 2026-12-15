// src/lib/issue-board/issue-key.ts
// Issue codes: a board has a short key ("SIP") and every issue shows as
// `<key>-<number>` ("SIP-01"). Shared by client and server; no imports, so the
// database bootstrap can use it too.
//
// The number is zero-padded to the digit count of the highest number the board
// has ever issued (minimum 2), so every code on a board has the same width and
// they all widen together: SIP-01..SIP-99, then SIP-001.., SIP-0001.. and so on.

export const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9]{1,4}$/
export const ISSUE_KEY_MAX_LENGTH = 5
const MIN_CODE_WIDTH = 2

/** Uppercase a typed key. Validity is checked separately with ISSUE_KEY_PATTERN. */
export function normalizeIssueKey(text: string): string {
  return text.trim().toUpperCase()
}

export function isValidIssueKey(key: string): boolean {
  return ISSUE_KEY_PATTERN.test(key)
}

/**
 * The key suggested from a board name, ignoring other boards: the name's
 * letters and digits in order, first 3 characters, uppercase. A leading digit
 * gets an I in front and a single character is padded, so the result is 2-4
 * characters.
 */
export function suggestIssueKey(name: string): string {
  let key = name
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(0, 3)
    .toUpperCase()
  if (key.length === 0) return 'ISS'
  if (!/^[A-Z]/.test(key)) key = `I${key}`
  while (key.length < 2) key += 'X'
  return key
}

/**
 * The suggested key made free: when `taken` already holds it, append 2, 3, ...
 * and shorten the base so the whole key stays within 5 characters.
 */
export function prefillIssueKey(name: string, taken: Iterable<string>): string {
  const used = new Set<string>()
  for (const k of taken) used.add(k.toUpperCase())
  const base = suggestIssueKey(name)
  if (!used.has(base)) return base
  for (let n = 2; ; n += 1) {
    const suffix = String(n)
    const candidate =
      base.slice(0, ISSUE_KEY_MAX_LENGTH - suffix.length) + suffix
    if (!used.has(candidate)) return candidate
  }
}

/** Digits of the highest number issued on a board (`nextNumber - 1`), at least 2. */
export function issueCodeWidth(nextNumber: number): number {
  const highest = Math.max(1, Math.floor(nextNumber) - 1)
  return Math.max(MIN_CODE_WIDTH, String(highest).length)
}

export function formatIssueCode(
  key: string,
  number: number,
  width: number,
): string {
  return `${key}-${String(number).padStart(width, '0')}`
}

/** A function that renders any number of one board as its code. */
export function issueCodeFormatter(board: {
  key: string
  nextNumber: number
}): (number: number) => string {
  const width = issueCodeWidth(board.nextNumber)
  return (number) => formatIssueCode(board.key, number, width)
}

/** `SIP-01`, `sip-1` and `SIP-001` all parse to `{ key: 'SIP', number: 1 }`. */
export function parseIssueCode(
  text: string,
): { key: string; number: number } | null {
  const m = /^([A-Za-z][A-Za-z0-9]{1,4})-(\d+)$/.exec(text.trim())
  if (!m) return null
  const number = Number(m[2])
  if (!Number.isSafeInteger(number) || number < 1) return null
  return { key: m[1].toUpperCase(), number }
}
