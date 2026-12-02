// @vitest-environment jsdom
// src/components/canvas/paste-target.test.ts
import { describe, expect, it } from 'vitest'
import { isPasteIntoField } from './paste-target'

function mount(html: string): HTMLElement {
  const host = document.createElement('div')
  host.innerHTML = html
  document.body.appendChild(host)
  return host
}

describe('isPasteIntoField', () => {
  it('is true for an input, a textarea and a contenteditable host', () => {
    const host = mount(
      '<input id="i"><textarea id="t"></textarea><div contenteditable="true"><b id="c">x</b></div>',
    )
    expect(isPasteIntoField(host.querySelector('#i'))).toBe(true)
    expect(isPasteIntoField(host.querySelector('#t'))).toBe(true)
    expect(isPasteIntoField(host.querySelector('#c'))).toBe(true)
  })

  it('is false for a plain element and for no target', () => {
    const host = mount('<div id="d"><button id="b">x</button></div>')
    expect(isPasteIntoField(host.querySelector('#d'))).toBe(false)
    expect(isPasteIntoField(host.querySelector('#b'))).toBe(false)
    expect(isPasteIntoField(null)).toBe(false)
  })
})
