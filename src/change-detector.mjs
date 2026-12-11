export const GRAY_W = 320
export const GRAY_H = 72
export const GRAY_FRAME_BYTES = GRAY_W * GRAY_H

export function selectSubtitleChangeFrames(
  grayBuf,
  {
    width = GRAY_W,
    height = GRAY_H,
    frameCount,
    sampleFps = 2,
    startSec = 0,
  } = {},
) {
  const frameBytes = width * height
  const N = frameCount ?? Math.floor(grayBuf.length / frameBytes)
  if (N <= 0) {
    return { keptIndices: [], keptTimestampsSec: [], staticHudPixels: 0, usedFallback: null }
  }

  const x0 = Math.floor(width * 0.1)
  const x1 = Math.floor(width * 0.9)
  const y0 = Math.floor(height * 0.18)
  const y1 = Math.floor(height * 0.95)
  const mw = x1 - x0
  const mh = y1 - y0
  const len = mw * mh

  function dilate1(mask) {
    const out = new Uint8Array(len)
    for (let y = 0; y < mh; y++) {
      for (let x = 0; x < mw; x++) {
        if (!mask[y * mw + x]) continue
        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy
          if (ny < 0 || ny >= mh) continue
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx
            if (nx < 0 || nx >= mw) continue
            out[ny * mw + nx] = 1
          }
        }
      }
    }
    return out
  }

  function runStrokeSelection(bidirectional) {
    const rawMasks = new Array(N)
    const freq = new Uint16Array(len)

    for (let f = 0; f < N; f++) {
      const base = f * frameBytes
      const mask = new Uint8Array(len)
      for (let y = y0; y < y1; y++) {
        const row = base + y * width
        for (let x = x0; x < x1; x++) {
          const p = grayBuf[row + x]
          const brightCandidate = p >= 180
          const darkCandidate = bidirectional && p <= 75
          if (!brightCandidate && !darkCandidate) continue

          let minN = 255
          let maxN = 0
          for (let dy = -2; dy <= 2; dy++) {
            const ny = y + dy
            if (ny < 0 || ny >= height) continue
            const nrow = base + ny * width
            for (let dx = -2; dx <= 2; dx++) {
              const nx = x + dx
              if (nx < 0 || nx >= width) continue
              const v = grayBuf[nrow + nx]
              if (v < minN) minN = v
              if (v > maxN) maxN = v
            }
          }
          const isStroke =
            (brightCandidate && p - minN >= (bidirectional ? 75 : 80)) ||
            (darkCandidate && maxN - p >= 75)
          if (isStroke) {
            const idx = (y - y0) * mw + (x - x0)
            mask[idx] = 1
            freq[idx]++
          }
        }
      }
      rawMasks[f] = mask
    }

    const staticMask = new Uint8Array(len)
    if (N >= 20) {
      const staticThresh = Math.floor(N * 0.35)
      for (let i = 0; i < len; i++) {
        if (freq[i] >= staticThresh) staticMask[i] = 1
      }
    }
    const staticDilated = dilate1(staticMask)
    let staticHudPixels = 0
    for (let i = 0; i < len; i++) {
      if (staticDilated[i]) staticHudPixels++
    }

    const frames = new Array(N)
    for (let f = 0; f < N; f++) {
      const m = rawMasks[f]
      let count = 0
      for (let i = 0; i < len; i++) {
        if (staticDilated[i]) m[i] = 0
        else if (m[i]) count++
      }
      frames[f] = { mask: m, dil: null, count }
    }

    const getDil = (obj) => {
      if (!obj.dil) obj.dil = dilate1(obj.mask)
      return obj.dil
    }

    const diffMetrics = (a, b) => {
      const da = getDil(a)
      const db = getDil(b)
      let onlyA = 0
      let onlyB = 0
      for (let i = 0; i < len; i++) {
        if (a.mask[i] && !db[i]) onlyA++
        if (b.mask[i] && !da[i]) onlyB++
      }
      const changed = onlyA + onlyB
      const relChange = Math.max(onlyA / Math.max(a.count, 1), onlyB / Math.max(b.count, 1))
      return { changed, relChange }
    }

    const MIN_TEXT_PX = 50
    const STABILITY_REL_CHANGE = 0.25
    const CHANGE_REL_THRESHOLD = 0.34
    const CHANGE_ABS_PX = 50

    const keptIndices = []
    let lastKept = null
    let emptyRun = 0

    for (let f = 0; f < N; f++) {
      const cur = frames[f]
      if (cur.count < MIN_TEXT_PX) {
        emptyRun++
        if (emptyRun >= 2) lastKept = null
        continue
      }
      emptyRun = 0

      if (f + 1 < N) {
        const next = frames[f + 1]
        if (next.count < MIN_TEXT_PX) continue
        if (diffMetrics(cur, next).relChange >= STABILITY_REL_CHANGE) continue
      }

      if (!lastKept) {
        keptIndices.push(f)
        lastKept = cur
      } else {
        const d = diffMetrics(lastKept, cur)
        if (d.relChange >= CHANGE_REL_THRESHOLD && d.changed >= CHANGE_ABS_PX) {
          keptIndices.push(f)
          lastKept = cur
        }
      }
    }

    return { keptIndices, staticHudPixels }
  }

  let usedFallback = null
  let res = runStrokeSelection(false)

  if (res.keptIndices.length < 2) {
    const bi = runStrokeSelection(true)
    if (bi.keptIndices.length > res.keptIndices.length) {
      res = bi
      usedFallback = 'bidirectional-stroke'
    }
  }

  if (res.keptIndices.length < 2) {
    const minStep = Math.max(1, Math.round(sampleFps))
    const fallbackIndices = [0]
    let lastIdx = 0
    for (let f = minStep; f < N; f++) {
      if (f - lastIdx < minStep) continue
      const baseA = lastIdx * frameBytes
      const baseB = f * frameBytes
      let sum = 0
      for (let y = y0; y < y1; y++) {
        const rowA = baseA + y * width
        const rowB = baseB + y * width
        for (let x = x0; x < x1; x++) {
          sum += Math.abs(grayBuf[rowA + x] - grayBuf[rowB + x])
        }
      }
      if (sum / len >= 7) {
        fallbackIndices.push(f)
        lastIdx = f
      }
    }
    res = { keptIndices: fallbackIndices, staticHudPixels: res.staticHudPixels }
    usedFallback = 'gray-scene-diff'
  }

  const keptTimestampsSec = res.keptIndices.map((idx) => Number((startSec + idx / sampleFps).toFixed(2)))
  return {
    keptIndices: res.keptIndices,
    keptTimestampsSec,
    staticHudPixels: res.staticHudPixels,
    usedFallback,
  }
}
