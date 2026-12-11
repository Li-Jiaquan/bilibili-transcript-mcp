import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { cacheDigest, readCache, writeCache } from './cache.mjs'
import { readBilibiliCookies, withBrowserSession } from './cdp-session.mjs'
import { GRAY_FRAME_BYTES, GRAY_H, GRAY_W, selectSubtitleChangeFrames } from './change-detector.mjs'
import {
  DEFAULT_PAGE_CHARS,
  DEFAULT_UA,
  findDrawtextFont,
  findFfmpegBinary,
  getCacheDir,
  getEnvCookieInfo,
  getVlmConfig,
} from './config.mjs'
import {
  fetchBiliJson,
  formatPaginatedReply,
  formatTimestamp,
  keyFromWbiUrl,
  parseVideoInput,
  renderPlainText,
  wbiSign,
} from './wbi.mjs'

const QUALITY_PREFERENCE = [32, 64, 16, 80]
const HARDSUB_VLM_CACHE_TTL_MS = 15 * 60 * 1000

function clamp(val, min, max, fallback) {
  const num = Number(val)
  if (!Number.isFinite(num)) return fallback
  return Math.min(Math.max(num, min), max)
}

function escapeFfmpegFontPath(fontPath) {
  return fontPath.replace(/\\/g, '/').replace(/:/g, '\\:')
}

function selectCompactVideoStreams(playData) {
  const urls = []
  let qualityId = null

  const dashVideos = Array.isArray(playData?.dash?.video) ? playData.dash.video : []
  if (dashVideos.length) {
    const scored = [...dashVideos].sort((a, b) => {
      const qa = QUALITY_PREFERENCE.indexOf(Number(a?.id))
      const qb = QUALITY_PREFERENCE.indexOf(Number(b?.id))
      const rankA = qa === -1 ? 999 + Number(a?.id || 0) : qa
      const rankB = qb === -1 ? 999 + Number(b?.id || 0) : qb
      if (rankA !== rankB) return rankA - rankB
      const codecA = Number(a?.codecid) === 7 ? 0 : 1
      const codecB = Number(b?.codecid) === 7 ? 0 : 1
      return codecA - codecB
    })
    const best = scored[0]
    if (best) {
      qualityId = Number(best.id) || null
      if (best.baseUrl) urls.push(best.baseUrl)
      if (best.base_url && !urls.includes(best.base_url)) urls.push(best.base_url)
      const backups = Array.isArray(best.backupUrl)
        ? best.backupUrl
        : Array.isArray(best.backup_url)
          ? best.backup_url
          : []
      for (const u of backups) {
        if (typeof u === 'string' && u && !urls.includes(u)) urls.push(u)
      }
    }
  }

  if (!urls.length && Array.isArray(playData?.durl) && playData.durl.length) {
    const first = playData.durl[0]
    if (first?.url) urls.push(first.url)
    if (Array.isArray(first?.backup_url)) {
      for (const u of first.backup_url) {
        if (typeof u === 'string' && u && !urls.includes(u)) urls.push(u)
      }
    }
    qualityId = Number(playData?.quality) || null
  }

  return { urls, qualityId }
}

async function getStreamAccess() {
  let cookieInfo = getEnvCookieInfo()
  let userAgent = DEFAULT_UA

  if (cookieInfo.source !== 'env') {
    await withBrowserSession(async (session) => {
      if (session?.userAgent) userAgent = session.userAgent
      if (session?.cdp) {
        cookieInfo = await readBilibiliCookies(session.cdp).catch(() => cookieInfo)
      }
    }).catch(() => {})
  }

  return { cookieInfo, userAgent }
}

export async function resolveBilibiliVideoStream({ bvid: rawInput, page: explicitPage, timeoutMs = 15_000 } = {}, access) {
  const { bvid, page } = await parseVideoInput(rawInput, explicitPage)
  const videoUrl = `https://www.bilibili.com/video/${bvid}/${page > 1 ? `?p=${page}` : ''}`
  const { cookieInfo, userAgent } = access ?? await getStreamAccess()
  const fetchOpts = {
    cookieHeader: cookieInfo.header,
    referer: videoUrl,
    userAgent,
    timeoutMs: Math.min(timeoutMs, 10_000),
  }
  const [viewRes, navRes] = await Promise.all([
    fetchBiliJson(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, fetchOpts),
    fetchBiliJson('https://api.bilibili.com/x/web-interface/nav', fetchOpts),
  ])

  if (!viewRes.ok || !viewRes.data || (viewRes.data.code && viewRes.data.code !== 0)) {
    const code = viewRes.data?.code
    throw new Error(
      code === -412
        ? 'B 站视频信息接口触发风控 (-412)。'
        : viewRes.data?.message || `获取视频信息失败 (HTTP ${viewRes.status})`,
    )
  }

  const vdata = viewRes.data.data
  const pages = Array.isArray(vdata?.pages) ? vdata.pages : []
  const totalPages = pages.length || 1
  const pageObj = pages.find((item) => Number(item?.page) === page)
  const title =
    pageObj?.part?.trim() && pages.length > 1
      ? `${vdata?.title?.trim() || bvid} - ${pageObj.part.trim()}`
      : pageObj?.part?.trim() || vdata?.title?.trim() || bvid
  const cid = Number(pageObj?.cid ?? (page === 1 ? vdata?.cid : undefined))
  if (!Number.isSafeInteger(cid) || cid <= 0) {
    throw new Error(`未找到分 P（P${page}）对应的 cid。`)
  }
  const duration = Number(pageObj?.duration ?? vdata?.duration ?? 0) || 0

  const navData = navRes.data?.data
  const loggedIn = typeof navData?.isLogin === 'boolean' ? navData.isLogin : null
  const imgKey = keyFromWbiUrl(navData?.wbi_img?.img_url)
  const subKey = keyFromWbiUrl(navData?.wbi_img?.sub_url)

  const playUrl =
    imgKey && subKey
      ? `https://api.bilibili.com/x/player/wbi/playurl?${wbiSign(
          { bvid, cid: String(cid), qn: '32', fnval: '16', fnver: '0', fourk: '0' },
          imgKey,
          subKey,
        )}`
      : `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${cid}&qn=32&fnval=16`

  const playRes = await fetchBiliJson(playUrl, fetchOpts)
  if (!playRes.ok || !playRes.data || (playRes.data.code && playRes.data.code !== 0)) {
    throw new Error(playRes.data?.message || `获取 B 站视频流地址失败 (HTTP ${playRes.status})`)
  }

  const { urls: streamUrls, qualityId } = selectCompactVideoStreams(playRes.data.data)
  if (!streamUrls.length) {
    throw new Error('未能从 B 站 playurl 接口解析出可用视频流地址。')
  }

  return {
    bvid,
    page,
    totalPages,
    cid,
    title,
    duration,
    streamUrls,
    qualityId,
    userAgent,
    loggedIn,
  }
}

function runFfmpeg(ffmpegBin, args, { timeoutMs = 180_000, captureStdout = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegBin, args, {
      stdio: ['ignore', captureStdout ? 'pipe' : 'ignore', 'pipe'],
      windowsHide: true,
    })
    const stdoutChunks = []
    if (captureStdout && child.stdout) {
      child.stdout.on('data', (chunk) => stdoutChunks.push(chunk))
    }
    let stderr = ''
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 8_000) stderr += chunk.toString('utf8')
    })

    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // Ignore kill error.
      }
      reject(new Error(`ffmpeg 执行超时（${Math.round(timeoutMs / 1000)}s）`))
    }, timeoutMs)

    child.once('error', (err) => {
      clearTimeout(timer)
      reject(new Error(`启动 ffmpeg 失败：${err.message}`))
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      if (code === 0) {
        resolve({ stderr, stdout: captureStdout ? Buffer.concat(stdoutChunks) : null })
      } else {
        reject(new Error(`ffmpeg 退出码 ${code}：${stderr.replace(/https?:\/\/\S+/gi, '[URL]').trim().slice(0, 400)}`))
      }
    })
  })
}

async function generateSubtitleSheetsByChange({
  duration,
  streamUrls,
  userAgent,
  safeStart,
  endSec,
  safeSampleFps,
  safeCropBottom,
  safeCropY,
  safeStrips,
  safeMaxWidth,
  safeMaxSheets,
  targetDir,
  ffmpegBin,
}) {
  const maxWindowSec = Math.max(600, safeMaxSheets * safeStrips * 2)
  const hasExplicitEnd = Number.isFinite(Number(endSec)) && Number(endSec) > safeStart
  const effectiveEndSec = hasExplicitEnd
    ? Math.min(Number(endSec), safeStart + 1800)
    : duration > 0
      ? Math.min(duration, safeStart + maxWindowSec)
      : safeStart + maxWindowSec
  const spanSec = Math.max(1, effectiveEndSec - safeStart)
  const ffmpegTimeoutMs = Math.max(120_000, Math.min(600_000, Math.round(spanSec * 1200)))

  const tmpDir = path.join(targetDir, '_tmp_frames')
  const concatFile = path.join(targetDir, 'concat.txt')
  mkdirSync(tmpDir)

  const fontPath = findDrawtextFont()
  const buildFilterComplex = (useDrawtext) => {
    const hiFilters = [`scale='min(${safeMaxWidth},iw)':-2`]
    if (useDrawtext && fontPath) {
      const escapedFont = escapeFfmpegFontPath(fontPath)
      const fmt = effectiveEndSec >= 3600 ? '%H\\\\\\:%M\\\\\\:%S' : '%M\\\\\\:%S'
      const offsetInt = Math.floor(safeStart)
      hiFilters.push(
        `drawtext=fontfile='${escapedFont}':text='%{pts\\:gmtime\\:${offsetInt}\\:${fmt}}':x=8:y=6:fontsize=20:fontcolor=yellow:box=1:boxcolor=black@0.72:boxborderw=4`,
      )
    }
    return (
      `[0:v]fps=${safeSampleFps},crop=iw:trunc(ih*${safeCropBottom}/2)*2:0:trunc(ih*${safeCropY}/2)*2,setpts=PTS-STARTPTS,split=2[hi][lo];` +
      `[hi]${hiFilters.join(',')}[out_hi];` +
      `[lo]scale=${GRAY_W}:${GRAY_H}:flags=bilinear,format=gray[out_lo]`
    )
  }

  let usedDrawtext = Boolean(fontPath)
  let grayBuf = null
  let lastErr = null

  try {
    for (const streamUrl of streamUrls) {
      const attempt = async (useDrawtext) => {
        for (const name of readdirSync(tmpDir)) {
          try {
            unlinkSync(path.join(tmpDir, name))
          } catch {
            // Ignore.
          }
        }
        const args = [
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-rw_timeout',
          '20000000',
          '-user_agent',
          userAgent,
          '-headers',
          'Referer: https://www.bilibili.com/\r\nOrigin: https://www.bilibili.com\r\n',
        ]
        if (safeStart > 0) args.push('-ss', String(safeStart))
        args.push(
          '-t',
          String(spanSec),
          '-i',
          streamUrl,
          '-filter_complex',
          buildFilterComplex(useDrawtext),
          '-map',
          '[out_hi]',
          '-an',
          '-sn',
          '-dn',
          '-q:v',
          '3',
          path.join(tmpDir, 'f_%06d.jpg'),
          '-map',
          '[out_lo]',
          '-f',
          'rawvideo',
          '-pix_fmt',
          'gray',
          'pipe:1',
        )
        const { stdout } = await runFfmpeg(ffmpegBin, args, { timeoutMs: ffmpegTimeoutMs, captureStdout: true })
        return stdout
      }

      try {
        grayBuf = await attempt(usedDrawtext)
        break
      } catch (err) {
        lastErr = err
        if (usedDrawtext) {
          try {
            usedDrawtext = false
            grayBuf = await attempt(false)
            break
          } catch (err2) {
            lastErr = err2
          }
        }
      }
    }

    if (!grayBuf) {
      throw lastErr || new Error('ffmpeg 双路流式抽帧失败。')
    }

    const frameFiles = readdirSync(tmpDir)
      .filter((name) => /^f_\d+\.jpg$/i.test(name))
      .sort()
    const grayCount = Math.floor(grayBuf.length / GRAY_FRAME_BYTES)
    const sampledFrames = Math.min(frameFiles.length, grayCount)
    if (sampledFrames === 0) {
      throw new Error('未从视频流中解码出有效帧，请检查起止时间范围。')
    }

    const sel = selectSubtitleChangeFrames(grayBuf, {
      width: GRAY_W,
      height: GRAY_H,
      frameCount: sampledFrames,
      sampleFps: safeSampleFps,
      startSec: safeStart,
    })

    const maxKept = safeMaxSheets * safeStrips
    let keptIndices = sel.keptIndices.length ? sel.keptIndices : [0]
    let keptTimestampsSec = sel.keptTimestampsSec.length ? sel.keptTimestampsSec : [safeStart]
    let truncatedByMaxSheets = false
    let nextStartSec = null

    if (keptIndices.length > maxKept) {
      truncatedByMaxSheets = true
      nextStartSec = Math.max(Math.floor(keptTimestampsSec[maxKept]), Math.floor(safeStart) + 1)
      keptIndices = keptIndices.slice(0, maxKept)
      keptTimestampsSec = keptTimestampsSec.slice(0, maxKept)
    }

    const hasMore = truncatedByMaxSheets || Boolean(duration > 0 && effectiveEndSec < duration - 0.5)
    if (!truncatedByMaxSheets && hasMore) {
      nextStartSec = Math.max(Math.floor(effectiveEndSec), Math.floor(safeStart) + 1)
    }

    const concatLines = keptIndices.map((idx) => {
      const absPath = path.join(tmpDir, frameFiles[idx]).replace(/\\/g, '/').replace(/'/g, "'\\''")
      return `file '${absPath}'`
    })
    writeFileSync(concatFile, concatLines.join('\n') + '\n', 'utf8')

    const outPattern = path.join(targetDir, 'sheet_%03d.jpg')
    await runFfmpeg(
      ffmpegBin,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        concatFile,
        '-vf',
        `tile=1x${safeStrips}:padding=4:margin=4:color=black`,
        '-q:v',
        '3',
        outPattern,
      ],
      { timeoutMs: 60_000 },
    )

    const sheetFiles = readdirSync(targetDir)
      .filter((name) => /^sheet_\d+\.jpg$/i.test(name))
      .sort()
    if (!sheetFiles.length) {
      throw new Error('拼图生成失败：未输出任何 sheet_*.jpg 文件。')
    }

    const sheets = sheetFiles.map((file, idx) => {
      const sliceTs = keptTimestampsSec.slice(idx * safeStrips, (idx + 1) * safeStrips)
      const sheetStart = sliceTs[0] ?? safeStart
      const sheetEnd = sliceTs[sliceTs.length - 1] ?? effectiveEndSec
      return {
        index: idx + 1,
        path: path.join(targetDir, file),
        startSec: sheetStart,
        endSec: sheetEnd,
        startLabel: formatTimestamp(sheetStart),
        endLabel: formatTimestamp(sheetEnd),
        stripTimestamps: sliceTs.map((t) => formatTimestamp(t)),
      }
    })

    const reductionPercent = Math.max(0, Math.round((1 - keptIndices.length / Math.max(sampledFrames, 1)) * 100))

    return {
      detectMode: 'change',
      sampleFps: safeSampleFps,
      sampledFrames,
      keptFrames: keptIndices.length,
      reductionPercent,
      staticHudPixels: sel.staticHudPixels,
      usedFallback: sel.usedFallback,
      outputDir: targetDir,
      sheets,
      startSec: safeStart,
      endSec: truncatedByMaxSheets && nextStartSec !== null ? nextStartSec : effectiveEndSec,
      intervalSec: Number((1 / safeSampleFps).toFixed(2)),
      stripsPerSheet: safeStrips,
      cropBottomRatio: safeCropBottom,
      cropYRatio: safeCropY,
      hasMore,
      nextStartSec,
      usedDrawtext,
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
    if (existsSync(concatFile)) {
      try {
        unlinkSync(concatFile)
      } catch {
        // Ignore cleanup error.
      }
    }
  }
}

export async function generateSubtitleSheets(options = {}) {
  const { outputDir, startSec = 0, endSec } = options
  if (endSec !== undefined && !(Number(endSec) > Number(startSec))) {
    throw new Error('结束时间必须大于起始时间。')
  }
  const parent = outputDir ? path.resolve(outputDir) : path.join(getCacheDir(), 'hardsub')
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const targetDir = mkdtempSync(path.join(parent, 'sheets-'))
  try {
    return await generateInDirectory(options, targetDir)
  } catch (err) {
    rmSync(targetDir, { recursive: true, force: true, maxRetries: 3 })
    throw err
  }
}

async function generateInDirectory({
  duration = 0,
  streamUrls,
  userAgent = DEFAULT_UA,
  detectMode = 'change',
  sampleFps = 2,
  startSec = 0,
  endSec,
  intervalSec = 2,
  cropBottomRatio = 0.24,
  cropYRatio,
  stripsPerSheet = 20,
  maxWidth = 960,
  maxSheets = 20,
  ffmpegBin = findFfmpegBinary(),
}, targetDir) {
  if (!ffmpegBin) {
    throw new Error('未找到 ffmpeg 可执行文件。')
  }
  const safeMode = detectMode === 'fixed' ? 'fixed' : 'change'
  const safeStart = Math.max(0, Number(startSec) || 0)
  const safeSampleFps = clamp(sampleFps, 0.5, 4, 2)
  const safeInterval = clamp(intervalSec, 0.5, 30, 2)
  const safeCropBottom = clamp(cropBottomRatio, 0.08, 1.0, 0.24)
  const safeCropY =
    cropYRatio !== undefined && cropYRatio !== null
      ? clamp(cropYRatio, 0, Math.max(0, 1 - safeCropBottom), 1 - safeCropBottom)
      : Math.max(0, 1 - safeCropBottom)
  const safeStrips = Math.round(clamp(stripsPerSheet, 4, 32, 20))
  const safeMaxWidth = Math.round(clamp(maxWidth, 320, 1920, 960))
  const safeMaxSheets = Math.round(clamp(maxSheets, 1, 100, 20))

  if (safeMode === 'change') {
    return generateSubtitleSheetsByChange({
      duration,
      streamUrls,
      userAgent,
      safeStart,
      endSec,
      safeSampleFps,
      safeCropBottom,
      safeCropY,
      safeStrips,
      safeMaxWidth,
      safeMaxSheets,
      targetDir,
      ffmpegBin,
    })
  }

  const maxWindowSec = safeMaxSheets * safeStrips * safeInterval
  const hasExplicitEnd = Number.isFinite(Number(endSec)) && Number(endSec) > safeStart
  const effectiveEndSec = hasExplicitEnd
    ? Math.min(Number(endSec), safeStart + maxWindowSec)
    : duration > 0
      ? Math.min(duration, safeStart + maxWindowSec)
      : safeStart + maxWindowSec
  const spanSec = Math.max(safeInterval, effectiveEndSec - safeStart)
  const ffmpegTimeoutMs = Math.max(120_000, Math.min(600_000, Math.round(spanSec * 1200)))
  const hasMore = Boolean(duration > 0 && effectiveEndSec < duration - 0.5)
  const nextStartSec = hasMore ? Math.max(Math.floor(effectiveEndSec), Math.floor(safeStart) + 1) : null

  const fontPath = findDrawtextFont()
  const buildFilter = (useDrawtext) => {
    const filters = [
      `fps=1/${safeInterval}`,
      `crop=iw:trunc(ih*${safeCropBottom}/2)*2:0:trunc(ih*${safeCropY}/2)*2`,
      'setpts=PTS-STARTPTS',
      `scale='min(${safeMaxWidth},iw)':-2`,
    ]
    if (useDrawtext && fontPath) {
      const escapedFont = escapeFfmpegFontPath(fontPath)
      const fmt = effectiveEndSec >= 3600 ? '%H\\\\\\:%M\\\\\\:%S' : '%M\\\\\\:%S'
      const offsetInt = Math.floor(safeStart)
      filters.push(
        `drawtext=fontfile='${escapedFont}':text='%{pts\\:gmtime\\:${offsetInt}\\:${fmt}}':x=8:y=6:fontsize=20:fontcolor=yellow:box=1:boxcolor=black@0.72:boxborderw=4`,
      )
    }
    filters.push(`tile=1x${safeStrips}:padding=4:margin=4:color=black`)
    return filters.join(',')
  }

  const outPattern = path.join(targetDir, 'sheet_%03d.jpg')
  let usedDrawtext = Boolean(fontPath)
  let lastErr = null
  let succeeded = false

  for (const streamUrl of streamUrls) {
    const attempt = async (useDrawtext) => {
      for (const name of readdirSync(targetDir)) {
        if (/^sheet_\d+\.jpg$/i.test(name)) unlinkSync(path.join(targetDir, name))
      }
      const args = [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-rw_timeout',
        '20000000',
        '-user_agent',
        userAgent,
        '-headers',
        'Referer: https://www.bilibili.com/\r\nOrigin: https://www.bilibili.com\r\n',
      ]
      if (safeStart > 0) args.push('-ss', String(safeStart))
      args.push(
        '-t',
        String(spanSec),
        '-i',
        streamUrl,
        '-an',
        '-sn',
        '-dn',
        '-vf',
        buildFilter(useDrawtext),
        '-q:v',
        '3',
        outPattern,
      )
      await runFfmpeg(ffmpegBin, args, { timeoutMs: ffmpegTimeoutMs })
    }

    try {
      await attempt(usedDrawtext)
      succeeded = true
      break
    } catch (err) {
      lastErr = err
      if (usedDrawtext) {
        try {
          usedDrawtext = false
          await attempt(false)
          succeeded = true
          break
        } catch (err2) {
          lastErr = err2
        }
      }
    }
  }

  if (!succeeded) {
    throw lastErr || new Error('ffmpeg 流式抽帧失败。')
  }

  const sheetFiles = readdirSync(targetDir)
    .filter((name) => /^sheet_\d+\.jpg$/i.test(name))
    .sort()
  if (!sheetFiles.length) {
    throw new Error('ffmpeg 未生成任何字幕拼图，请检查视频时长或起止时间范围。')
  }

  const sheets = sheetFiles.map((file, idx) => {
    const sheetStart = safeStart + idx * safeStrips * safeInterval
    const sheetEnd = Math.min(effectiveEndSec, sheetStart + safeStrips * safeInterval)
    const stripTimestamps = []
    for (let s = 0; s < safeStrips; s++) {
      const t = sheetStart + s * safeInterval
      if (t > effectiveEndSec + 0.01) break
      stripTimestamps.push(formatTimestamp(t))
    }
    return {
      index: idx + 1,
      path: path.join(targetDir, file),
      startSec: Number(sheetStart.toFixed(2)),
      endSec: Number(sheetEnd.toFixed(2)),
      startLabel: formatTimestamp(sheetStart),
      endLabel: formatTimestamp(sheetEnd),
      stripTimestamps,
    }
  })

  return {
    detectMode: 'fixed',
    outputDir: targetDir,
    sheets,
    startSec: safeStart,
    endSec: effectiveEndSec,
    intervalSec: safeInterval,
    stripsPerSheet: safeStrips,
    cropBottomRatio: safeCropBottom,
    cropYRatio: safeCropY,
    hasMore,
    nextStartSec,
    usedDrawtext,
  }
}

function parseTimeLabelToSec(label, fallbackSec = 0) {
  const parts = String(label || '')
    .trim()
    .split(':')
    .map((x) => Number(x))
  if (parts.some((n) => !Number.isFinite(n))) return fallbackSec
  if (parts.length === 2) return parts[0] * 60 + parts[1]
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  return fallbackSec
}

function parseVlmJsonResponse(rawText) {
  const cleaned = String(rawText || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim()

  const start = cleaned.indexOf('[')
  const end = cleaned.lastIndexOf(']')
  if (start !== -1 && end > start) {
    try {
      const arr = JSON.parse(cleaned.slice(start, end + 1))
      if (Array.isArray(arr)) return arr
    } catch {
      // Fall through to line parser.
    }
  }

  const lines = []
  for (const line of cleaned.split(/\r?\n/)) {
    const m = line.match(/\[?(\d{1,2}:\d{2}(?::\d{2})?)\]?\s*[:\-]?\s*(.+)$/)
    if (m) {
      lines.push({ time: m[1], text: m[2].trim() })
    }
  }
  return lines
}

async function callVlmForSheet(sheet, vlmConfig, title) {
  const imgB64 = readFileSync(sheet.path).toString('base64')
  const prompt =
    `这是一张由视频《${title}》按时间顺序自上而下纵向拼接的字幕条长图（时间范围 ${sheet.startLabel} - ${sheet.endLabel}）。` +
    `每条画面左上角可能有黄色时间戳，末尾若出现纯黑填充条请忽略。\n` +
    `请逐条提取画面中清晰可见的硬字幕原文，严格输出 JSON 数组，格式为：[{"time":"MM:SS","text":"字幕原文"}]。\n` +
    `要求：\n1. 只输出画面硬字幕原文，不要翻译、不要总结、不要解释。\n2. 没有字幕的条直接跳过。\n3. 连续多条完全相同的字幕合并为一条（保留最早时间戳）。`

  const endpoint = `${vlmConfig.baseUrl}/chat/completions`
  let lastErr = null
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${vlmConfig.apiKey}`,
        },
        body: JSON.stringify({
          model: vlmConfig.model,
          temperature: 0.1,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: prompt },
                { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${imgB64}` } },
              ],
            },
          ],
        }),
        signal: AbortSignal.timeout(60_000),
      }).catch(() => {
        throw new Error('视觉接口请求失败，请检查网络和接口配置。')
      })

      if (!res.ok) {
        await res.body?.cancel()
        const err = new Error(`VLM API 返回 HTTP ${res.status}`)
        if ((res.status === 429 || res.status >= 500) && attempt === 0) {
          lastErr = err
          await new Promise((r) => setTimeout(r, 1_500))
          continue
        }
        throw err
      }

      const json = await res.json()
      const content = json?.choices?.[0]?.message?.content
      const rawText = Array.isArray(content)
        ? content.map((c) => (typeof c?.text === 'string' ? c.text : '')).join('\n')
        : String(content || '')
      return parseVlmJsonResponse(rawText).map((item) => ({
        from: parseTimeLabelToSec(item?.time, sheet.startSec),
        content: String(item?.text || '').trim(),
      }))
    } catch (err) {
      lastErr = err
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 1_000))
      }
    }
  }
  throw lastErr || new Error(`VLM 识别拼图 #${sheet.index} 失败`)
}

export async function transcribeSheetsWithVlm({ sheets, vlmConfig, title, intervalSec = 2 }) {
  const results = new Array(sheets.length)
  const concurrency = 2
  let cursor = 0

  async function worker() {
    while (cursor < sheets.length) {
      const idx = cursor++
      results[idx] = await callVlmForSheet(sheets[idx], vlmConfig, title)
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, sheets.length) }, () => worker()))

  const merged = []
  for (const list of results) {
    for (const item of list || []) {
      if (!item.content) continue
      const prev = merged[merged.length - 1]
      if (prev && prev.content === item.content) continue
      merged.push({ from: item.from, to: item.from + intervalSec, content: item.content })
    }
  }

  for (let i = 0; i < merged.length - 1; i++) {
    const nextFrom = merged[i + 1].from
    if (nextFrom > merged[i].from) {
      merged[i].to = Math.min(nextFrom, merged[i].from + Math.max(intervalSec * 3, 6))
    }
  }

  return merged
}

export async function extractBilibiliHardsub({
  bvid: rawInput,
  page: explicitPage,
  mode = 'auto',
  detectMode = 'change',
  sampleFps = 2,
  startSec = 0,
  endSec,
  intervalSec = 2,
  cropBottomRatio = 0.24,
  cropYRatio,
  stripsPerSheet = 20,
  maxWidth = 960,
  maxSheets = 20,
  outputDir,
  vlmBaseUrl,
  vlmApiKey,
  vlmModel,
  keepSheets = true,
  noCache = false,
} = {}) {
  const ffmpegBin = findFfmpegBinary()
  if (!ffmpegBin) {
    return {
      status: 'dependency_missing',
      diagnostics: ['未找到 ffmpeg 可执行文件。请安装 ffmpeg 并加入 PATH 或通过 BILIBILI_FFMPEG_BIN 指定路径。'],
    }
  }

  const parsed = await parseVideoInput(rawInput, explicitPage)
  const vlm = getVlmConfig({ baseUrl: vlmBaseUrl, apiKey: vlmApiKey, model: vlmModel })
  const effectiveMode = mode === 'auto' ? (vlm.configured ? 'vlm' : 'sheets') : mode

  const access = await getStreamAccess()
  const vlmCacheKey = cacheDigest({
    ...parsed, detectMode, startSec, endSec, sampleFps, intervalSec, cropBottomRatio, cropYRatio,
    stripsPerSheet, maxWidth, maxSheets, keepSheets, outputDir: outputDir && path.resolve(outputDir),
    model: vlm.model, endpoint: vlm.baseUrl, apiKey: vlm.apiKey,
    source: access.cookieInfo.source, cookie: access.cookieInfo.header,
  })

  if (effectiveMode === 'vlm' && vlm.configured && !noCache) {
    const cached = readCache('hardsub-vlm', vlmCacheKey)
    if (cached?.status === 'success' && Array.isArray(cached.sheets) && cached.sheets.every(sheet => existsSync(sheet.path))) {
      return { ...cached, cached: true }
    }
  }

  const streamInfo = await resolveBilibiliVideoStream(parsed, access)
  const sheetRes = await generateSubtitleSheets({
    bvid: streamInfo.bvid,
    page: streamInfo.page,
    duration: streamInfo.duration,
    streamUrls: streamInfo.streamUrls,
    userAgent: streamInfo.userAgent,
    detectMode,
    sampleFps,
    startSec,
    endSec,
    intervalSec,
    cropBottomRatio,
    cropYRatio,
    stripsPerSheet,
    maxWidth,
    maxSheets,
    outputDir,
    ffmpegBin,
  })

  if (effectiveMode === 'vlm') {
    if (!vlm.configured) {
      return {
        status: 'vlm_not_configured',
        method: 'stream-sheets',
        bvid: streamInfo.bvid,
        page: streamInfo.page,
        totalPages: streamInfo.totalPages,
        title: streamInfo.title,
        duration: streamInfo.duration,
        qualityId: streamInfo.qualityId,
        ...sheetRes,
        diagnostics: [
          '未配置云端视觉模型 API Key（请设置环境变量 BILIBILI_VLM_API_KEY，以及可选的 BILIBILI_VLM_BASE_URL / BILIBILI_VLM_MODEL）。已保留生成的字幕拼图，当前多模态 Agent 可直接读取图片识字。',
        ],
      }
    }

    let entries
    try {
      entries = await transcribeSheetsWithVlm({
        sheets: sheetRes.sheets,
        vlmConfig: vlm,
        title: streamInfo.title,
        intervalSec: sheetRes.intervalSec,
      })
    } finally {
      if (!keepSheets) rmSync(sheetRes.outputDir, { recursive: true, force: true, maxRetries: 3 })
    }

    const doc = {
      status: 'success',
      method: 'stream-vlm',
      vlmModel: vlm.model,
      bvid: streamInfo.bvid,
      page: streamInfo.page,
      totalPages: streamInfo.totalPages,
      cid: streamInfo.cid,
      title: streamInfo.title,
      duration: streamInfo.duration,
      qualityId: streamInfo.qualityId,
      language: 'hardsub',
      entries,
      plainText: renderPlainText(entries),
      detectMode: sheetRes.detectMode,
      sampledFrames: sheetRes.sampledFrames,
      keptFrames: sheetRes.keptFrames,
      reductionPercent: sheetRes.reductionPercent,
      startSec: sheetRes.startSec,
      endSec: sheetRes.endSec,
      hasMore: sheetRes.hasMore,
      nextStartSec: sheetRes.nextStartSec,
      outputDir: keepSheets ? sheetRes.outputDir : null,
      sheets: keepSheets ? sheetRes.sheets : [],
      diagnostics: [
        `已通过 B 站流式抽帧（不落盘保存视频）并调用云端视觉模型 ${vlm.model} 提取硬字幕。`,
      ],
    }
    writeCache('hardsub-vlm', vlmCacheKey, doc, HARDSUB_VLM_CACHE_TTL_MS)
    return doc
  }

  return {
    status: 'sheets_ready',
    method: 'stream-sheets',
    bvid: streamInfo.bvid,
    page: streamInfo.page,
    totalPages: streamInfo.totalPages,
    cid: streamInfo.cid,
    title: streamInfo.title,
    duration: streamInfo.duration,
    qualityId: streamInfo.qualityId,
    ...sheetRes,
    agentHint:
      '已按字幕变化流式生成带时间戳的字幕条拼图（未下载视频文件、零本地 GPU、已自动跳过无字幕片段与重复帧）。请直接使用看图/读文件工具（如 read_file）依次读取下方 sheets 中的 JPG 拼图，按自上而下顺序提取并合并残留重复字幕。若配置了 BILIBILI_VLM_API_KEY，下次将自动在后台完成云端识字。',
    diagnostics: [
      sheetRes.detectMode === 'change'
        ? `已通过字幕变化检测流式生成拼图（${sheetRes.sampleFps} fps 采样 ${sheetRes.sampledFrames} 帧 → 保留 ${sheetRes.keptFrames} 帧，减少 ${sheetRes.reductionPercent}% 冗余）。`
        : '已通过固定间隔流式抽帧生成硬字幕拼图（零 API Key 模式）。',
    ],
  }
}

export function formatHardsubReply(result, { offset = 0, maxChars = DEFAULT_PAGE_CHARS, format = 'text' } = {}) {
  if (format === 'json') return JSON.stringify(result, null, 2)
  if (result.status === 'success') {
    const base = formatPaginatedReply(result, { offset, maxChars, format })
    if (result.hasMore && result.nextStartSec !== null) {
      return `${base}\n\n[分段提示：当前仅提取至 ${formatTimestamp(result.endSec)}，可用 start_sec=${result.nextStartSec} 继续提取后续画面硬字幕]`
    }
    return base
  }

  if (result.status === 'sheets_ready' || result.status === 'vlm_not_configured') {
    const modeDesc =
      result.detectMode === 'change'
        ? `字幕变化检测（${result.sampleFps} fps 采样 ${result.sampledFrames} 帧 → 保留 ${result.keptFrames} 帧，减少 ${result.reductionPercent}% 冗余）`
        : `固定间隔（每 ${result.intervalSec}s 一帧）`
    const lines = [
      `标题：${result.title}`,
      `BV 号：${result.bvid}（P${result.page}${result.totalPages > 1 ? ` / 共 ${result.totalPages} P` : ''}，视频时长 ${formatTimestamp(result.duration)}）`,
      `流式区间：${formatTimestamp(result.startSec)} ~ ${formatTimestamp(result.endSec)}（底部裁切 ${Math.round(result.cropBottomRatio * 100)}%，共 ${result.sheets.length} 张拼图）`,
      `检测模式：${modeDesc}`,
      `输出目录：${result.outputDir}`,
      '',
      '拼图列表（请依次读图识别并合并残留重复字幕）：',
      ...result.sheets.map(
        (s) => `- Sheet ${s.index} [${s.startLabel} - ${s.endLabel}]（${s.stripTimestamps.length} 条）：${s.path}`,
      ),
    ]
    if (result.hasMore && result.nextStartSec !== null) {
      lines.push('', `分段提示：视频尚未结束，后续请传入 start_sec=${result.nextStartSec} 继续流式抽帧。`)
    }
    if (result.agentHint) {
      lines.push('', result.agentHint)
    } else if (Array.isArray(result.diagnostics) && result.diagnostics.length) {
      lines.push('', result.diagnostics.join(' '))
    }
    return lines.join('\n')
  }

  const details = Array.isArray(result.diagnostics) ? result.diagnostics.join(' ') : ''
  return `硬字幕提取失败（status=${result.status}）：${details || '未知错误'}`
}
