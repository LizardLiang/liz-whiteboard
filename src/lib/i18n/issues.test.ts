// The issue-board dictionary: both languages carry the same placeholders, and
// the English texts the server and upload routes send are translated.

import { describe, expect, it } from 'vitest'
import { issuesEn } from './locales/issues-en'
import { issuesZhTW } from './locales/issues-zh-TW'
import { tError } from './t-error'
import { translate } from './translate'
import type { TFunction } from './translate'
import {
  SESSION_COOKIE_CONFLICT_MESSAGE,
  originRefusedMessage,
} from '@/lib/auth/errors'
import { ISSUE_CONFLICT_MESSAGE } from '@/lib/issue-board/mutate'

function leaves(node: object, prefix = ''): Array<[string, string]> {
  return Object.entries(node).flatMap(([key, value]) =>
    typeof value === 'string'
      ? [[prefix + key, value] as [string, string]]
      : leaves(value as object, `${prefix}${key}.`),
  )
}

const placeholders = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort()

const zh: TFunction = (key, vars) => translate('zh-TW', key, vars)
const en: TFunction = (key, vars) => translate('en', key, vars)

describe('issue-board dictionary', () => {
  const zhLeaves = new Map(leaves(issuesZhTW))

  it('keeps every placeholder in the zh-TW text', () => {
    for (const [key, text] of leaves(issuesEn)) {
      expect([key, placeholders(zhLeaves.get(key) ?? '')]).toEqual([
        key,
        placeholders(text),
      ])
    }
  })

  it('has Chinese text for every key', () => {
    for (const [key, text] of zhLeaves) {
      expect([key, /[一-鿿]/.test(text)]).toEqual([key, true])
    }
  })
})

describe('server and upload messages on the issue screens', () => {
  it.each([
    [SESSION_COOKIE_CONFLICT_MESSAGE, '多個登入 Cookie'],
    [originRefusedMessage('board.example.com'), 'board.example.com 登入'],
    [ISSUE_CONFLICT_MESSAGE, '其他人已變更此議題'],
    ['Due date cannot be before the start date', '截止日期不可早於開始日期'],
    ['A label named "bug" already exists on this board', '名為「bug」的標籤'],
    ['Key SIP is already used by board Sprint', '代號 SIP 已由看板「Sprint」'],
    ['Upload failed (500)', '上傳失敗（500）'],
    ['The file is larger than 25 MB.', '檔案大於 25 MB'],
  ])('translates %s', (message, expected) => {
    expect(tError(zh, new Error(message))).toContain(expected)
    expect(tError(en, new Error(message))).toBe(message)
  })
})
