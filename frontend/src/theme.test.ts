import { describe, expect, it } from 'vitest'
import css from './index.css?raw'

function extractBlock(source: string, marker: string): string {
  const start = source.indexOf(marker)
  if (start === -1) throw new Error(`Missing block: ${marker}`)
  const brace = source.indexOf('{', start)
  let depth = 0
  for (let i = brace; i < source.length; i++) {
    if (source[i] === '{') depth++
    else if (source[i] === '}') {
      depth--
      if (depth === 0) return source.slice(brace + 1, i)
    }
  }
  throw new Error(`Unclosed block: ${marker}`)
}

function parseHexVars(block: string): Record<string, string> {
  const vars: Record<string, string> = {}
  for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/g)) {
    vars[match[1]] = match[2].toUpperCase()
  }
  return vars
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255)
  const channel = (v: number) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

function contrast(a: string, b: string): number {
  const [la, lb] = [luminance(a), luminance(b)]
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

const lightBlock = extractBlock(css, ':root {')
const darkMedia = extractBlock(css, '@media (prefers-color-scheme: dark)')
const darkBlock = extractBlock(darkMedia, ':root {')

const light = parseHexVars(lightBlock)
const dark = parseHexVars(darkBlock)

const REQUIRED_COLOR_TOKENS = [
  '--bg',
  '--surface',
  '--surface-2',
  '--ink',
  '--muted',
  '--primary',
  '--primary-strong',
  '--primary-soft',
  '--on-primary',
  '--green',
  '--green-soft',
  '--highlight',
  '--on-highlight',
  '--border',
  '--border-strong',
  '--error',
  '--error-soft',
  '--warn-bg',
  '--warn-fg',
]

const CONTRAST_CHECKS: [string, string, number][] = [
  ['--ink', '--bg', 4.5],
  ['--ink', '--surface', 4.5],
  ['--ink', '--surface-2', 4.5],
  ['--muted', '--bg', 4.5],
  ['--muted', '--surface', 4.5],
  ['--muted', '--surface-2', 4.5],
  ['--primary', '--bg', 4.5],
  ['--primary', '--surface', 4.5],
  ['--primary', '--primary-soft', 4.5],
  ['--on-primary', '--primary', 4.5],
  ['--on-primary', '--primary-strong', 4.5],
  ['--green', '--bg', 4.5],
  ['--green', '--surface', 4.5],
  ['--green', '--green-soft', 4.5],
  ['--on-highlight', '--highlight', 4.5],
  ['--error', '--bg', 4.5],
  ['--error', '--surface', 4.5],
  ['--error', '--error-soft', 4.5],
  ['--warn-fg', '--warn-bg', 4.5],
  ['--border-strong', '--bg', 3.0],
  ['--border-strong', '--surface', 3.0],
  ['--border-strong', '--surface-2', 3.0],
]

describe('design tokens (ticket A0, NFR-1, NFR-7)', () => {
  it('defines every required token in both light and dark themes and removes legacy orange', () => {
    for (const token of REQUIRED_COLOR_TOKENS) {
      expect(light[token], `light ${token}`).toMatch(/^#[0-9A-F]{6}$/)
      expect(dark[token], `dark ${token}`).toMatch(/^#[0-9A-F]{6}$/)
    }
    expect(css).not.toMatch(/#a63c08/i)
    expect(css).toContain('--scrim:')
    expect(css).toContain('--font-serif:')
  })

  it('contains no external URLs (NFR-1 local-only guarantee)', () => {
    expect(css).not.toMatch(/url\(\s*['"]?https?:\/\//i)
    expect(css).not.toMatch(/@import\s+['"]?https?:\/\//i)
  })

  it.each([
    ['light', light],
    ['dark', dark],
  ])('meets WCAG 2.2 AA contrast ratios in %s theme', (_name, palette) => {
    for (const [fg, bg, minRatio] of CONTRAST_CHECKS) {
      const ratio = contrast(palette[fg], palette[bg])
      expect(ratio, `${fg} (${palette[fg]}) on ${bg} (${palette[bg]})`).toBeGreaterThanOrEqual(
        minRatio,
      )
    }
  })
})
