#!/usr/bin/env node
// The Dock icons carried as PNGs (resources/icon.png, icon-dev.png, app-icons/*.png) are rendered
// edge-to-edge, so the dev app draws ~24% larger than every neighbour just like the packaged .icns
// did. Apple's grid is an 824px tile in a 1024px canvas; apply it to the PNG set too.
import { join } from 'node:path'
import { readFileSync, writeFileSync } from 'node:fs'
import { decodePng, encodePng, resizeImage } from '../windows/trim-windows-icon-source.mjs'
import { APPLE_ICON_TILE_RATIO, insetIconCanvas } from './inset-macos-icon-canvas.mjs'

const TARGETS = [
  'resources/icon.png',
  'resources/icon-dev.png',
  'resources/app-icons/app-blue.png',
  'resources/app-icons/app-watercolor.png'
]

for (const relative of TARGETS) {
  const path = join(process.cwd(), relative)
  const image = decodePng(readFileSync(path))
  // Work on a 1024 canvas so the tile ratio is the same at every source size, then scale back.
  const canvas = image.width === 1024 ? image : resizeImage(image, 1024, 1024)
  const inset = insetIconCanvas(canvas, APPLE_ICON_TILE_RATIO)
  const final = image.width === 1024 ? inset : resizeImage(inset, image.width, image.height)
  writeFileSync(path, encodePng(final))
  console.log(
    `${relative}: ${image.width}px tile inset to ${Math.round(
      (image.width * APPLE_ICON_TILE_RATIO * 100) / 100
    )}px`
  )
}
