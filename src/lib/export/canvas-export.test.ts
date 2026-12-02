import { describe, expect, it, vi } from 'vitest'
import {
  canvasExportBounds,
  fetchImageHrefs,
  pngExportDimensions,
  serializeCanvasSceneSvg,
} from './canvas-export'
import type { CanvasElement } from '@/lib/canvas-engine/scene'
import { sceneFrom } from '@/lib/canvas-engine/scene'

const style = {
  fill: '#ffffff',
  stroke: '#2563eb',
  strokeWidth: 4,
  fontSize: 16,
  color: '#0f172a',
  cornerRadius: 8,
  textAlign: 'left' as const,
  verticalAlign: 'top' as const,
  fontWeight: 'normal' as const,
  fontStyle: 'normal' as const,
  underline: false,
  strikethrough: false,
  textRuns: [],
  role: null,
  step: '',
  cardShadow: 'auto' as const,
  cardBorder: 'subtle' as const,
}

const measure = (text: string, spec: { fontSize: number }) =>
  text.length * spec.fontSize * 0.5

function rectangle(patch: Partial<CanvasElement> = {}): CanvasElement {
  return {
    id: 'rect',
    kind: 'rectangle',
    x: 10,
    y: 20,
    width: 100,
    height: 50,
    rotation: 0,
    zIndex: 0,
    text: 'A&B <node>',
    style,
    ...patch,
  }
}

describe('canvas export', () => {
  it('rejects an empty scene', () => {
    expect(() => canvasExportBounds(sceneFrom([]), measure)).toThrow(
      /nothing to export/i,
    )
  })

  it('expands bounds for stroke, arrowheads, groups, and fixed padding', () => {
    const scene = sceneFrom([rectangle()])
    expect(canvasExportBounds(scene, measure)).toEqual({
      x: -4,
      y: 6,
      width: 128,
      height: 78,
    })
  })

  it('does not widen the bounds past the frame for a wrapped todo line', () => {
    const wrapped = rectangle({
      text: '☐ a bbbbbbb ccccccc ddddddd',
      width: 100,
      height: 200,
    })
    const empty = rectangle({ text: null, width: 100, height: 200 })
    expect(canvasExportBounds(sceneFrom([wrapped]), measure)).toEqual(
      canvasExportBounds(sceneFrom([empty]), measure),
    )
  })

  it('applies proportional export padding independently on each axis', () => {
    const scene = sceneFrom([
      rectangle({
        x: 0,
        y: 0,
        width: 1_000,
        height: 10,
        text: null,
        style: { ...style, strokeWidth: 0 },
      }),
    ])

    expect(canvasExportBounds(scene, measure)).toEqual({
      x: -100,
      y: -12,
      width: 1_200,
      height: 34,
    })
  })

  it('includes horizontal and multiline text overflow in the bounds', () => {
    const scene = sceneFrom([
      rectangle({
        kind: 'text',
        x: 10,
        y: 20,
        width: 0,
        height: 0,
        text: 'abcdefghij\nsecond',
        style: { ...style, fontSize: 20 },
      }),
    ])

    expect(canvasExportBounds(scene, measure)).toEqual({
      x: 6,
      y: 16,
      width: 124,
      height: 80,
    })
  })

  it('treats zero-width measured text as drawable', () => {
    const scene = sceneFrom([
      rectangle({
        kind: 'text',
        width: 0,
        height: 0,
        text: '\u200b',
      }),
    ])

    expect(canvasExportBounds(scene, () => 0)).toEqual({
      x: 6,
      y: 16,
      width: 25,
      height: 46.4,
    })
  })

  it('rejects a connector whose zero-width stroke renders nothing', () => {
    const connector = rectangle({
      kind: 'connector',
      text: null,
      style: { ...style, strokeWidth: 0 },
      connector: {
        source: { kind: 'point', point: { x: 0, y: 0 } },
        target: { kind: 'point', point: { x: 100, y: 100 } },
        routing: 'straight',
      },
    })

    expect(() => canvasExportBounds(sceneFrom([connector]), measure)).toThrow(
      /nothing to export/i,
    )
  })

  it('serializes escaped text, viewBox, theme text, and solid background', () => {
    const measureSpy = vi.fn((text: string) => text.length * 8)
    const svg = serializeCanvasSceneSvg({
      scene: sceneFrom([rectangle()]),
      theme: 'dark',
      background: 'solid',
      backgroundColor: '#020617',
      measureText: measureSpy,
    })

    expect(svg).toContain('<svg xmlns="http://www.w3.org/2000/svg"')
    expect(svg).toContain('fill="#020617"')
    expect(svg).toContain('A&amp;B &lt;node&gt;')
    expect(svg).toContain('viewBox="-4 6 128 78"')
    expect(measureSpy).toHaveBeenCalled()
  })

  it('serializes weight, style and decoration bars for a styled label', () => {
    const svg = serializeCanvasSceneSvg({
      scene: sceneFrom([
        rectangle({
          style: {
            ...style,
            fontWeight: 'bold',
            fontStyle: 'italic',
            underline: true,
          },
        }),
      ]),
      theme: 'light',
      background: 'transparent',
      backgroundColor: '#ffffff',
      measureText: measure,
    })
    expect(svg).toContain('font-weight="bold"')
    expect(svg).toContain('font-style="italic"')
    // One underline bar in the text colour, drawn as a thin rect.
    expect(svg).toMatch(/<rect [^>]*fill="#0f172a" stroke="none"\/>/)
  })

  it('serializes a run-styled label as one text node per line with a tspan per piece', () => {
    const svg = serializeCanvasSceneSvg({
      scene: sceneFrom([
        rectangle({
          text: 'ab cd',
          style: {
            ...style,
            textRuns: [
              {
                start: 3,
                end: 5,
                fontWeight: 'bold',
                fontSize: 24,
                color: '#ef4444',
                underline: true,
              },
            ],
          },
        }),
      ]),
      theme: 'light',
      background: 'transparent',
      backgroundColor: '#ffffff',
      measureText: measure,
    })
    expect(svg.match(/<text /g)).toHaveLength(1)
    expect(svg).toMatch(/<tspan [^>]*font-size="16"[^>]*>ab <\/tspan>/)
    expect(svg).toMatch(
      /<tspan [^>]*fill="#ef4444" font-size="24" font-weight="bold">cd<\/tspan>/,
    )
    // The underline bar takes the run's colour, not the label's.
    expect(svg).toMatch(/<rect [^>]*fill="#ef4444" stroke="none"\/>/)
  })

  it('exports a done todo as a box, a tick, a strike and a fade, with no marker glyph', () => {
    const svg = serializeCanvasSceneSvg({
      scene: sceneFrom([
        rectangle({ text: '☑ done\n☐ open', width: 200, height: 100 }),
      ]),
      theme: 'light',
      background: 'transparent',
      backgroundColor: '#ffffff',
      measureText: measure,
    })
    expect(svg).not.toContain('☑')
    expect(svg).not.toContain('☐')
    // Done line: a faded group holding the box, the tick, the text and the strike bar.
    const faded = svg.slice(
      svg.indexOf('<g opacity="0.5">'),
      svg.indexOf('</g>'),
    )
    expect(faded).toMatch(/<rect [^>]*rx="[^"]+"[^>]*stroke="#0f172a"/)
    expect(faded).toMatch(/<path d="M [^"]+L [^"]+L [^"]+"/)
    expect(faded).toContain('done')
    expect(faded).toMatch(/<rect [^>]*stroke="none"\/>/)
    // The open line follows the fade: a box, no tick and no strike.
    const open = svg.slice(svg.indexOf('</g>'))
    expect(open).toContain('open')
    expect(open).toMatch(/<rect [^>]*rx="[^"]+"/)
    expect(open).not.toContain('<path')
    expect(open).not.toContain('stroke="none"')
  })

  it('leaves weight and style attributes off plain text', () => {
    const svg = serializeCanvasSceneSvg({
      scene: sceneFrom([rectangle()]),
      theme: 'light',
      background: 'transparent',
      backgroundColor: '#ffffff',
      measureText: measure,
    })
    expect(svg).not.toContain('font-weight')
    expect(svg).not.toContain('font-style')
  })

  it('serializes exact shared shape and connector geometry with matching paint', () => {
    const svg = serializeCanvasSceneSvg({
      scene: sceneFrom([
        rectangle({ text: null }),
        rectangle({
          id: 'connector',
          kind: 'connector',
          text: null,
          connector: {
            source: { kind: 'point', point: { x: 0, y: 0 } },
            target: { kind: 'point', point: { x: 100, y: 0 } },
            routing: 'straight',
          },
        }),
      ]),
      theme: 'light',
      background: 'transparent',
      backgroundColor: '#ffffff',
      measureText: measure,
    })

    expect(svg).toContain(
      '<rect x="10" y="20" width="100" height="50" rx="8" ry="8" fill="#ffffff" stroke="#2563eb" stroke-width="4"/>',
    )
    expect(svg).toContain(
      '<path d="M 0 0 L 100 0" fill="none" stroke="#2563eb" stroke-width="4"/>',
    )
    expect(svg).toContain('stroke-linejoin="round" stroke-linecap="round"')
  })

  it('omits the background rectangle in transparent mode', () => {
    const svg = serializeCanvasSceneSvg({
      scene: sceneFrom([rectangle({ text: null })]),
      theme: 'light',
      background: 'transparent',
      backgroundColor: '#ffffff',
      measureText: (text) => text.length * 8,
    })
    expect(svg).not.toContain('data-export-background')
  })

  it('removes XML-forbidden controls from serialized text', () => {
    const invalidText = `safe${String.fromCharCode(0, 8, 0xd800)}text`
    const svg = serializeCanvasSceneSvg({
      scene: sceneFrom([rectangle({ text: invalidText })]),
      theme: 'light',
      background: 'transparent',
      backgroundColor: '#ffffff',
      measureText: measure,
    })

    expect(svg).toContain('safe')
    expect(svg).toContain('text')
    expect(svg).not.toContain(String.fromCharCode(0))
    expect(svg).not.toContain(String.fromCharCode(8))
    expect(svg).not.toContain(String.fromCharCode(0xd800))
  })

  it('normalizes URL and invalid SVG paints to safe colors', () => {
    const svg = serializeCanvasSceneSvg({
      scene: sceneFrom([
        rectangle({
          style: {
            ...style,
            fill: 'url(https://example.test/fill)',
            stroke: 'url(#stroke)',
            color: 'url(data:text/plain,unsafe)',
          },
        }),
      ]),
      theme: 'light',
      background: 'solid',
      backgroundColor: 'url(#background)',
      measureText: measure,
    })

    expect(svg).not.toContain('url(')
    expect(svg).toContain('fill="#000000" stroke="#000000"')
    expect(svg).toContain('<text fill="#0f172a"')
    expect(svg).toContain('data-export-background="true"')
    expect(svg).toContain('fill="#ffffff"')
  })

  it('guards PNG dimensions and total pixel count before allocation', () => {
    expect(() =>
      pngExportDimensions({ x: 0, y: 0, width: 9_000, height: 10 }),
    ).toThrow(/too large/i)
    expect(() =>
      pngExportDimensions({ x: 0, y: 0, width: 5_000, height: 5_000 }),
    ).toThrow(/too large/i)
    expect(pngExportDimensions({ x: 0, y: 0, width: 100, height: 50 })).toEqual(
      { width: 200, height: 100 },
    )
  })

  describe('image elements', () => {
    const picture = (): CanvasElement => ({
      id: 'pic',
      kind: 'image',
      x: 0,
      y: 0,
      width: 300,
      height: 200,
      rotation: 0,
      zIndex: 0,
      text: null,
      style,
      image: { assetId: 'asset-1', naturalWidth: 1200, naturalHeight: 800 },
    })

    it('counts a picture in the export bounds', () => {
      const bounds = canvasExportBounds(sceneFrom([picture()]), measure)
      expect(bounds.width).toBeGreaterThan(300)
      expect(bounds.height).toBeGreaterThan(200)
    })

    it('inlines the picture as a data URL', () => {
      const svg = serializeCanvasSceneSvg({
        scene: sceneFrom([picture()]),
        theme: 'light',
        background: 'transparent',
        backgroundColor: '#ffffff',
        measureText: measure,
        imageHrefs: new Map([['asset-1', 'data:image/png;base64,AAAA']]),
      })
      expect(svg).toContain(
        '<image x="0" y="0" width="300" height="200" preserveAspectRatio="none" href="data:image/png;base64,AAAA"/>',
      )
    })

    it('exports a picture it could not fetch as the placeholder rect', () => {
      const svg = serializeCanvasSceneSvg({
        scene: sceneFrom([picture()]),
        theme: 'light',
        background: 'transparent',
        backgroundColor: '#ffffff',
        measureText: measure,
      })
      expect(svg).not.toContain('<image')
      expect(svg).toContain('<rect x="0" y="0" width="300" height="200"')
    })

    it('gives up on a picture fetch after 8 s, so the export never hangs', async () => {
      const abort = new AbortController()
      const timeout = vi
        .spyOn(AbortSignal, 'timeout')
        .mockReturnValue(abort.signal)
      const stalled = vi.fn(
        (_url: unknown, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new Error('timed out')),
            )
          }),
      )
      try {
        const pending = fetchImageHrefs(
          sceneFrom([picture()]),
          undefined,
          stalled as unknown as typeof fetch,
        )
        expect(timeout).toHaveBeenCalledWith(8000)
        abort.abort()
        // The timed-out picture is left out, which exports as the placeholder.
        expect((await pending).size).toBe(0)
      } finally {
        timeout.mockRestore()
      }
    })
  })
})
