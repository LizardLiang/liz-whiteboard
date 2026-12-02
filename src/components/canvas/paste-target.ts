// src/components/canvas/paste-target.ts
// Whether a DOM event target is a text field that owns its own paste.

const FIELD_SELECTOR = 'input, textarea, [contenteditable="true"]'

/**
 * True when `target` is, or sits inside, an input, a textarea or a
 * contenteditable host. A `paste` that bubbles up from one of these belongs to
 * the field, not to the board.
 */
export function isPasteIntoField(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(FIELD_SELECTOR) !== null
}
