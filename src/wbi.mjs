import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { DEFAULT_PAGE_CHARS, DEFAULT_UA, getPreferredLanguages, isSubtitleResponseUrl, isAllowedBilibiliHost } from './config.mjs'

const WBI_MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
]

export function wbiSign(params, imgKey, subKey, wtsOverride) {
  const raw = imgKey + subKey
  const mixinKey = WBI_MIXIN_KEY_ENC_TAB.map((i) => raw[i] || '').join('').slice(0, 32)
  const wts = String(wtsOverride ?? Math.floor(Date.now() / 1000))
  const merged = { ...params, wts }
  const query = Object.keys(merged)
    .sort()
    .map((key) => {
      const value = String(merged[key]).replace(/[!'()*]/g, '')
      return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`
    })
    .join('&')
  const wRid = createHash('md5').update(query + mixinKey).digest('hex')
  return `${query}&w_rid=${wRid}`
}

export function keyFromWbiUrl(raw) {
  if (typeof raw !== 'string') return ''
  const file = raw.split('/').pop() || ''
  return file.split('.')[0] || ''
}

export function extractBvid(input) {
  const match = String(input || '').match(/BV[0-9A-Za-z]{10}/)
  return match ? match[0] : null
}

export async function parseVideoInput(rawInput, explicitPage) {
  let text = String(rawInput || '').trim()
  if (!text) throw new Error('视频号或链接不能为空。')

  if (/^https?:\/\/(?:b23\.tv|bili2233\.cn)\//i.test(text)) {
    try {
      let url = new URL(text)
      url.protocol = 'https:'
      for (let hop = 0; hop < 5; hop++) {
        if (url.protocol !== 'https:' || url.username || url.password || url.port || !isAllowedBilibiliHost(url.hostname)) break
        text = url.href
        if (extractBvid(text)) break
        const resp = await fetch(url, {
          redirect: 'manual',
          headers: { 'User-Agent': DEFAULT_UA },
          signal: AbortSignal.timeout(8_000),
        })
        await resp.body?.cancel()
        const location = resp.headers.get('location')
        if (!location || resp.status < 300 || resp.status >= 400) break
        url = new URL(location, url)
      }
    } catch {
      // Fall through to normal extraction.
    }
  }

  const bvid = extractBvid(text)
  if (!bvid) throw new Error('未能从输入中解析出有效 BV 号。')

  let page = 1
  if (Number.isInteger(explicitPage) && explicitPage >= 1) {
    page = explicitPage
  } else {
    try {
      const parsedUrl = new URL(text)
      const pVal = Number(parsedUrl.searchParams.get('p'))
      if (Number.isInteger(pVal) && pVal >= 1) page = pVal
    } catch {
      const pMatch = text.match(/[?&]p=(\d+)/)
      if (pMatch) {
        const pVal = Number(pMatch[1])
        if (Number.isInteger(pVal) && pVal >= 1) page = pVal
      }
    }
  }

  return { bvid, page }
}

export function pickSubtitleTrack(tracks, preferred = getPreferredLanguages()) {
  if (!Array.isArray(tracks) || !tracks.length) return null
  for (const lang of preferred) {
    const found = tracks.find(
      (t) => String(t?.lan || '').toLowerCase().replaceAll('_', '-') === lang && t?.subtitle_url,
    )
    if (found) return found
  }
  return tracks.find((t) => t?.subtitle_url) || null
}

export function extractSubtitleEntries(payload) {
  const body = payload?.body
  if (!Array.isArray(body)) return []
  const entries = []
  for (const item of body) {
    if (!item || typeof item !== 'object') continue
    const content = typeof item.content === 'string' ? item.content.trim() : ''
    const from = typeof item.from === 'number' && Number.isFinite(item.from) ? item.from : Number(item.from)
    const toRaw = typeof item.to === 'number' && Number.isFinite(item.to) ? item.to : Number(item.to)
    if (!content || !Number.isFinite(from)) continue
    entries.push({ from, to: Number.isFinite(toRaw) ? toRaw : from, content })
  }
  return entries
}

export function formatTimestamp(sec) {
  const total = Math.max(0, Math.floor(Number(sec) || 0))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) {
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

export function formatSrtTime(sec) {
  const msTotal = Math.max(0, Math.round((Number(sec) || 0) * 1000))
  const h = Math.floor(msTotal / 3_600_000)
  const m = Math.floor((msTotal % 3_600_000) / 60_000)
  const s = Math.floor((msTotal % 60_000) / 1000)
  const ms = msTotal % 1000
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`
}

export function renderPlainText(entries) {
  return entries.map((e) => e.content).join('\n')
}

export function renderMarkdown(doc) {
  const lines = [
    `# ${doc.title || doc.bvid}`,
    '',
    `- BV 号：\`${doc.bvid}\``,
    `- 分 P：P${doc.page}${doc.totalPages > 1 ? ` / 共 ${doc.totalPages} P` : ''}`,
    `- 语言：\`${doc.language || 'unknown'}\``,
    `- 字幕条目：${doc.entries.length} 条`,
    '',
    '---',
    '',
  ]
  for (const e of doc.entries) {
    lines.push(`[${formatTimestamp(e.from)}] ${e.content}`)
  }
  return lines.join('\n')
}

export function renderSrt(entries) {
  const blocks = []
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    const end = e.to > e.from ? e.to : e.from + 2
    blocks.push(`${i + 1}\n${formatSrtTime(e.from)} --> ${formatSrtTime(end)}\n${e.content}`)
  }
  return blocks.join('\n\n') + (blocks.length ? '\n' : '')
}

export function formatPaginatedReply(doc, { offset = 0, maxChars = DEFAULT_PAGE_CHARS, format = 'text' } = {}) {
  if (format === 'json') return JSON.stringify(doc, null, 2)
  if (doc.status !== 'success') {
    const details = Array.isArray(doc.diagnostics) ? doc.diagnostics.join(' ') : ''
    return `抓取失败（status=${doc.status}）：${details || '未知错误'}`
  }

  let fullContent
  if (format === 'markdown') {
    fullContent = renderMarkdown(doc)
  } else if (format === 'srt') {
    fullContent = renderSrt(doc.entries)
  } else {
    fullContent = doc.plainText ?? renderPlainText(doc.entries)
  }

  const chars = Array.from(fullContent)
  const total = chars.length
  const safeOffset = Math.max(0, Number(offset) || 0)
  const safeMax = Math.max(1, Number(maxChars) || DEFAULT_PAGE_CHARS)
  const slice = chars.slice(safeOffset, safeOffset + safeMax).join('')
  const sliceLen = Array.from(slice).length

  if (format === 'markdown' || format === 'srt') {
    if (safeOffset + sliceLen < total) {
      return `${slice}\n\n……（已截断，共 ${total} 字，用 offset=${safeOffset + sliceLen} 继续）`
    }
    return slice
  }

  const header =
    `标题：${doc.title}\n` +
    `BV 号：${doc.bvid}（P${doc.page}${doc.totalPages > 1 ? ` / 共 ${doc.totalPages} P` : ''}）\n` +
    `语言：${doc.language || 'unknown'}（方式：${doc.method}${doc.cached ? '，命中缓存' : ''}）\n` +
    `条目：${doc.entries.length} 条，共 ${total} 字\n` +
    `——————————\n`

  if (safeOffset + sliceLen < total) {
    return `${header}${slice}\n\n……（已截断，用 offset=${safeOffset + sliceLen} 继续）`
  }
  return `${header}${slice}`
}

export function saveTranscriptToFile(doc, savePath, format = 'auto') {
  if (doc.status !== 'success') {
    throw new Error(`无法保存未成功的字幕结果（status=${doc.status}）`)
  }
  const absPath = path.resolve(savePath)
  mkdirSync(path.dirname(absPath), { recursive: true })
  const ext = path.extname(absPath).toLowerCase()
  const resolvedFormat =
    format !== 'auto'
      ? format
      : ext === '.srt'
        ? 'srt'
        : ext === '.md'
          ? 'markdown'
          : ext === '.json'
            ? 'json'
            : 'text'

  let content
  if (resolvedFormat === 'srt') content = renderSrt(doc.entries)
  else if (resolvedFormat === 'markdown') content = renderMarkdown(doc)
  else if (resolvedFormat === 'json') content = JSON.stringify(doc, null, 2)
  else content = doc.plainText ?? renderPlainText(doc.entries)

  writeFileSync(absPath, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
  return { path: absPath, format: resolvedFormat, bytes: Buffer.byteLength(content, 'utf8') }
}

export async function fetchBiliJson(
  url,
  { cookieHeader = '', referer = 'https://www.bilibili.com/', userAgent = DEFAULT_UA, timeoutMs = 8_000 } = {},
) {
  const headers = {
    Referer: referer,
    Origin: 'https://www.bilibili.com',
    'User-Agent': userAgent,
    Accept: 'application/json, text/plain, */*',
  }
  const api = URL.parse(url)?.origin === 'https://api.bilibili.com'
  if (!api && !isSubtitleResponseUrl(url)) throw new Error('无效的 B 站字幕地址。')
  if (api && cookieHeader) headers.Cookie = cookieHeader

  let resp
  try {
    resp = await fetch(url, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(Math.max(1_500, timeoutMs)),
    })
  } catch (err) {
    if (err.name === 'TimeoutError') throw err
    throw new Error('B 站接口请求失败，请检查网络和请求配置。')
  }

  let data
  try {
    data = await resp.json()
  } catch {
    data = undefined
  }
  return { ok: resp.ok, status: resp.status, data }
}
