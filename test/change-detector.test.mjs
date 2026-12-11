import assert from 'node:assert/strict'
import test from 'node:test'
import { GRAY_FRAME_BYTES, GRAY_H, GRAY_W, selectSubtitleChangeFrames } from '../src/change-detector.mjs'

function drawBox(buf, frameIdx, x, y, w, h, val) {
  const base = frameIdx * GRAY_FRAME_BYTES
  for (let dy = 0; dy < h; dy++) {
    const yy = y + dy
    if (yy < 0 || yy >= GRAY_H) continue
    for (let dx = 0; dx < w; dx++) {
      const xx = x + dx
      if (xx < 0 || xx >= GRAY_W) continue
      buf[base + yy * GRAY_W + xx] = val
    }
  }
}

function drawOutlinedText(buf, frameIdx, xStart, yStart, countChars, charWidth = 10, bright = 240, outline = 20) {
  for (let c = 0; c < countChars; c++) {
    const x = xStart + c * (charWidth + 4)
    drawBox(buf, frameIdx, x - 1, yStart - 1, charWidth + 2, 12, outline)
    // Draw alternating stroke bars so bright pixels have dark neighbors within 2px.
    for (let s = 0; s < charWidth; s += 3) {
      drawBox(buf, frameIdx, x + s, yStart, 2, 10, bright)
    }
  }
}

test('selectSubtitleChangeFrames removes static HUD, skips unstable flicker, and keeps subtitle changes', () => {
  const N = 30
  const buf = Buffer.alloc(N * GRAY_FRAME_BYTES, 40)

  // Static HUD bar present in ALL frames (should be auto-subtracted).
  for (let f = 0; f < N; f++) {
    drawOutlinedText(buf, f, 40, 15, 6, 8)
  }

  // Unstable single-frame flicker at f=2 (should be rejected by stability gate).
  drawOutlinedText(buf, 2, 60, 42, 8)

  // Subtitle A stable across f=6..11
  for (let f = 6; f <= 11; f++) {
    drawOutlinedText(buf, f, 50, 44, 9)
  }

  // Empty gap f=12..15

  // Subtitle B stable across f=16..22 (shifted position / different strokes)
  for (let f = 16; f <= 22; f++) {
    drawOutlinedText(buf, f, 95, 44, 10)
  }

  const res = selectSubtitleChangeFrames(buf, { frameCount: N, sampleFps: 2, startSec: 10 })
  assert.ok(res.staticHudPixels > 0, 'should detect and remove static HUD pixels')
  assert.equal(res.usedFallback, null)
  assert.deepEqual(res.keptIndices, [6, 16])
  assert.deepEqual(res.keptTimestampsSec, [13, 18])
})

test('selectSubtitleChangeFrames falls back to gray-scene-diff when no text strokes exist', () => {
  const N = 8
  const buf = Buffer.alloc(N * GRAY_FRAME_BYTES, 100)
  for (let f = 4; f < N; f++) {
    buf.fill(140, f * GRAY_FRAME_BYTES, (f + 1) * GRAY_FRAME_BYTES)
  }
  const res = selectSubtitleChangeFrames(buf, { frameCount: N, sampleFps: 2, startSec: 0 })
  assert.equal(res.usedFallback, 'gray-scene-diff')
  assert.ok(res.keptIndices.includes(0))
  assert.ok(res.keptIndices.includes(4))
})
