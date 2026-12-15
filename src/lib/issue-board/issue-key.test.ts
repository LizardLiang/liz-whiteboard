// src/lib/issue-board/issue-key.test.ts
// Issue codes: key prefill, zero-padded width, and parsing a typed code.

import { describe, expect, it } from 'vitest'
import {
  formatIssueCode,
  isValidIssueKey,
  issueCodeFormatter,
  issueCodeWidth,
  normalizeIssueKey,
  parseIssueCode,
  prefillIssueKey,
  suggestIssueKey,
} from './issue-key'

describe('Issues show a board-key code: key prefill', () => {
  it('takes the first 3 characters of a one-word name', () => {
    expect(suggestIssueKey('Sippos')).toBe('SIP')
    expect(suggestIssueKey('qa')).toBe('QA')
  })

  it('takes the first 3 letters and digits of a multi-word name', () => {
    expect(suggestIssueKey('Sippos ERP')).toBe('SIP')
    expect(suggestIssueKey('my big issue board')).toBe('MYB')
    expect(suggestIssueKey('a b c d e f g')).toBe('ABC')
  })

  it('drops spaces and symbols before taking the first 3', () => {
    expect(suggestIssueKey('  Sippos -- ERP!! ')).toBe('SIP')
    expect(suggestIssueKey('R&D')).toBe('RD')
    expect(suggestIssueKey('R & D tools')).toBe('RDT')
  })

  it('prefixes I when the name starts with a digit', () => {
    expect(suggestIssueKey('2024 plan')).toBe('I202')
    expect(suggestIssueKey('2024')).toBe('I202')
  })

  it('pads a one-character result to two characters', () => {
    expect(suggestIssueKey('x')).toBe('XX')
  })

  it('falls back to ISS for an empty or symbol-only name', () => {
    expect(suggestIssueKey('')).toBe('ISS')
    expect(suggestIssueKey('  !!! ')).toBe('ISS')
  })

  it('appends 2, 3, ... on a clash', () => {
    expect(prefillIssueKey('Sippos', ['SIP'])).toBe('SIP2')
    expect(prefillIssueKey('Sippos', ['SIP', 'SIP2'])).toBe('SIP3')
    expect(prefillIssueKey('Sippos', ['sip'])).toBe('SIP2')
    expect(prefillIssueKey('a b c d e', ['ABC'])).toBe('ABC2')
    expect(prefillIssueKey('a b c d e', ['ABC', 'ABC2'])).toBe('ABC3')
  })

  it('only ever produces keys the validator accepts', () => {
    for (const name of ['', 'x', '2024', 'Sippos ERP', 'ünï çödé', '日本語']) {
      expect(isValidIssueKey(prefillIssueKey(name, []))).toBe(true)
    }
  })

  it('validates typed keys: 2-5 uppercase letters or digits, letter first', () => {
    expect(normalizeIssueKey(' erp ')).toBe('ERP')
    for (const ok of ['SI', 'SIP', 'A1B2C'])
      expect(isValidIssueKey(ok)).toBe(true)
    for (const bad of ['S', 'SIPPOS', '1AB', 'AB-', 'ab', ''])
      expect(isValidIssueKey(bad)).toBe(false)
  })
})

describe('Issues show a board-key code: Two-digit codes and Codes widen together', () => {
  const widthAfter = (highestIssued: number) =>
    issueCodeWidth(highestIssued + 1)

  it('uses two digits until number 100 has been issued', () => {
    expect(widthAfter(0)).toBe(2)
    expect(widthAfter(1)).toBe(2)
    expect(widthAfter(99)).toBe(2)
  })

  it('widens to three digits at 100, four at 1000, five at 10000', () => {
    expect(widthAfter(100)).toBe(3)
    expect(widthAfter(999)).toBe(3)
    expect(widthAfter(1000)).toBe(4)
    expect(widthAfter(9999)).toBe(4)
    expect(widthAfter(10000)).toBe(5)
  })

  it('pads a number to the given width and never truncates a longer one', () => {
    expect(formatIssueCode('SIP', 1, 2)).toBe('SIP-01')
    expect(formatIssueCode('SIP', 99, 2)).toBe('SIP-99')
    expect(formatIssueCode('SIP', 1, 3)).toBe('SIP-001')
    expect(formatIssueCode('SIP', 100, 3)).toBe('SIP-100')
    expect(formatIssueCode('SIP', 10000, 5)).toBe('SIP-10000')
  })

  it('renders every code of a board at the width of its highest issued number', () => {
    const codeOf = issueCodeFormatter({ key: 'SIP', nextNumber: 101 })
    expect(codeOf(1)).toBe('SIP-001')
    expect(codeOf(100)).toBe('SIP-100')
    const wide = issueCodeFormatter({ key: 'SIP', nextNumber: 10001 })
    expect(wide(1)).toBe('SIP-00001')
    expect(wide(10000)).toBe('SIP-10000')
  })

  it('never shrinks when the top issue is deleted (nextNumber only grows)', () => {
    expect(issueCodeFormatter({ key: 'SIP', nextNumber: 101 })(1)).toBe(
      'SIP-001',
    )
  })
})

describe('Issues show a board-key code: parsing a typed code', () => {
  it('resolves SIP-1, SIP-01 and SIP-001 to the same number', () => {
    for (const text of ['SIP-1', 'SIP-01', 'SIP-001', ' SIP-00001 ']) {
      expect(parseIssueCode(text)).toEqual({ key: 'SIP', number: 1 })
    }
  })

  it('ignores the case of the key', () => {
    expect(parseIssueCode('sip-12')).toEqual({ key: 'SIP', number: 12 })
  })

  it('rejects text that is not a code', () => {
    for (const bad of [
      '',
      'SIP',
      'SIP-',
      'SIP-0',
      '-5',
      'S-1',
      'SIPPOS-1',
      'SIP-1a',
      '#5',
      '5',
    ]) {
      expect(parseIssueCode(bad)).toBeNull()
    }
  })
})
