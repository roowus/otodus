import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  decodePng,
  findOpaqueBounds
} from '../../config/scripts/desktop-distribution/windows/trim-windows-icon-source.mjs'
import { APPLE_ICON_TILE_RATIO } from '../../config/scripts/desktop-distribution/macos/inset-macos-icon-canvas.mjs'

const rendererRoot = import.meta.dirname
const logoSvg = readFileSync(join(rendererRoot, '..', '..', 'resources', 'logo.svg'), 'utf8')
const faviconSvg = readFileSync(join(rendererRoot, 'public', 'favicon.svg'), 'utf8')
const entryPoints = ['index.html', 'web-index.html'].map((name) => ({
  name,
  html: readFileSync(join(rendererRoot, name), 'utf8')
}))

function documentBody(svg: string): string {
  return svg.replace(/<\?xml[^>]*\?>\s*/g, '').trim()
}

function pathData(svg: string): string[] {
  return [...svg.matchAll(/<path d="([^"]+)"/g)].map((match) =>
    match[1].replace(/\s+/g, ' ').trim()
  )
}

describe('brand assets', () => {
  // A <title> sibling before <svg> makes the file invalid standalone XML, so every
  // <img src> of it renders nothing (naturalWidth 0) without any build error.
  it.each([
    ['logo', logoSvg],
    ['favicon', faviconSvg]
  ])('%s svg is a single rooted document', (_name, svg) => {
    const body = documentBody(svg)
    expect(body.startsWith('<svg')).toBe(true)
    expect(body.endsWith('</svg>')).toBe(true)
    expect(body.indexOf('<title')).toBeGreaterThan(body.indexOf('<svg'))
  })

  it('favicon carries the current logo outline', () => {
    expect(pathData(faviconSvg)).toEqual(pathData(logoSvg))
  })

  it('favicon stays transparent with a square canvas', () => {
    expect(faviconSvg).not.toMatch(/<rect\b/)
    const viewBox = /viewBox="([^"]+)"/.exec(faviconSvg)?.[1]?.trim().split(/\s+/).map(Number)
    expect(viewBox).toHaveLength(4)
    expect(viewBox![2]).toBe(viewBox![3])
  })

  it('logo mark is white for the dark landing tile', () => {
    expect(logoSvg).toMatch(/fill="#ffffff"/)
  })

  it.each(entryPoints)('$name links a favicon the bundler serves', ({ html }) => {
    const href = /<link[^>]*rel="icon"[^>]*href="([^"]+)"/.exec(html)?.[1]
    expect(href).toBe('/favicon.svg')
    expect(existsSync(join(rendererRoot, 'public', 'favicon.svg'))).toBe(true)
  })
})

// The docs site logo ships to its own public directory, and three components there render it.
describe('docs site logo', () => {
  const docsLogoSvg = readFileSync(
    join(rendererRoot, '..', '..', 'docs', 'site', 'public', 'docs', 'logo.svg'),
    'utf8'
  )

  it('matches the app logo outline', () => {
    expect(pathData(docsLogoSvg)).toEqual(pathData(logoSvg))
  })

  it('is a single rooted document', () => {
    const body = documentBody(docsLogoSvg)
    expect(body.startsWith('<svg')).toBe(true)
    expect(body.endsWith('</svg>')).toBe(true)
  })
})

// The Dock icons drawn from PNGs must sit on Apple's grid. An edge-to-edge tile renders ~24%
// larger than every neighbour, which is a real, visible defect: the dev app and the blue icon both
// shipped that way. Apple's grid is an 824px tile in a 1024px canvas, so every edge needs a margin.
describe('app icon grid', () => {
  const icons = [
    ['dev icon', join(rendererRoot, '..', '..', 'resources', 'icon-dev.png')],
    ['classic icon', join(rendererRoot, '..', '..', 'resources', 'icon.png')],
    ['blue icon', join(rendererRoot, '..', '..', 'resources', 'app-icons', 'app-blue.png')],
    [
      'watercolor icon',
      join(rendererRoot, '..', '..', 'resources', 'app-icons', 'app-watercolor.png')
    ]
  ] as const

  it.each(icons)('%s keeps an Apple-grid margin on every edge', (_name, path) => {
    const image = decodePng(readFileSync(path))
    const bounds = findOpaqueBounds(image)
    expect(bounds, 'the icon has no opaque pixels').toBeTruthy()
    // The tile is 824 of 1024, so each edge needs half the leftover: 100px at 1024. Allow a pixel
    // of rounding at the smaller sizes.
    const expected = Math.round((image.width * (1 - APPLE_ICON_TILE_RATIO)) / 2)
    expect(bounds!.minX).toBeGreaterThanOrEqual(expected - 1)
    expect(bounds!.minY).toBeGreaterThanOrEqual(expected - 1)
    expect(image.width - (bounds!.minX + bounds!.width)).toBeGreaterThanOrEqual(expected - 1)
    expect(image.height - (bounds!.minY + bounds!.height)).toBeGreaterThanOrEqual(expected - 1)
  })
})
