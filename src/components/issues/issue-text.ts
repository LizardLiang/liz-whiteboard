// Dictionary keys for the values the list model names in English.

import type { TFunction } from '@/lib/i18n/translate'

const PRIORITY_KEYS = ['none', 'urgent', 'high', 'medium', 'low'] as const

/** The priority's name in the active language; unknown values read as none. */
export function priorityText(t: TFunction, priority: number): string {
  return t(`issues.priority.${PRIORITY_KEYS[priority] ?? PRIORITY_KEYS[0]}`)
}
