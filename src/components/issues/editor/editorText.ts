// The translator of the notes editor. The upload handlers and widgets are not
// React, so MarkdownEditor hands `t` to them through this facet.

import { Facet } from '@codemirror/state'
import type { TFunction } from '@/lib/i18n/translate'
import { translate } from '@/lib/i18n/translate'

const english: TFunction = (key, vars) => translate('en', key, vars)

export const editorT = Facet.define<TFunction, TFunction>({
  combine: (values) => values[0] ?? english,
})
