import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

export const PROBE_BVID = 'BV1nJ411V7bd'
export const PROBE_PAGE = 103
export const DEFAULT_PAGE_CHARS = 4_000
export const DEFAULT_CDP_PORT = 9222
export const DEFAULT_LANG_PRIORITY = ['zh-hans', 'zh-cn', 'zh', 'zh-tw', 'ai-zh', 'en']
export const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const ALLOWED_BILI_HOSTS = new Set(['bilibili.com', 'b23.tv', 'bili2233.cn'])
const ALLOWED_SUBTITLE_HOSTS = new Set([
  'aisubtitle.hdslb.com',
  'subtitle.bilibili.com',
  'aisubtitle.bilibili.com',
])

export function getProfileDir() {
  const envDir = process.env.BILIBILI_PROFILE_DIR?.trim()
  if (envDir) return path.resolve(envDir)
  const legacyDir = path.join(homedir(), '.chrome-cdp')
  if (existsSync(legacyDir)) return legacyDir
  return path.join(homedir(), '.bilibili-transcript', 'browser-profile')
}

export function getCacheDir() {
  const envDir = process.env.BILIBILI_CACHE_DIR?.trim()
  if (envDir) return path.resolve(envDir)
  return path.join(homedir(), '.cache', 'bili-transcript')
}

export function getCdpUrl() {
  const raw = process.env.BILIBILI_CDP_URL?.trim() || `http://127.0.0.1:${DEFAULT_CDP_PORT}`
  return raw.replace(/\/+$/, '')
}

export function getCdpOrigin() {
  try {
    return new URL(getCdpUrl()).origin
  } catch {
    return null
  }
}

export function getCdpPort() {
  try {
    const parsed = new URL(getCdpUrl())
    const port = Number(parsed.port)
    if (Number.isInteger(port) && port > 0 && port <= 65535) return port
  } catch {
    // Fallback to default port.
  }
  return DEFAULT_CDP_PORT
}

export function getPreferredLanguages() {
  const raw = process.env.BILIBILI_SUBTITLE_LANGS?.trim()
  if (!raw) return [...DEFAULT_LANG_PRIORITY]
  const parsed = raw
    .split(',')
    .map((s) => s.trim().toLowerCase().replaceAll('_', '-'))
    .filter(Boolean)
  return parsed.length ? parsed : [...DEFAULT_LANG_PRIORITY]
}

export function getEnvCookieInfo(env = process.env) {
  const rawCookie = env.BILIBILI_COOKIE?.trim()
  if (rawCookie) {
    const hasSessData = /(?:^|;\s*)SESSDATA=[^;\s]+/i.test(rawCookie)
    return { header: rawCookie, hasSessData, cookieCount: rawCookie.split(';').filter(Boolean).length, source: 'env' }
  }
  const sessData = env.BILIBILI_SESSDATA?.trim()
  if (sessData) {
    return { header: `SESSDATA=${sessData}`, hasSessData: true, cookieCount: 1, source: 'env' }
  }
  return { header: '', hasSessData: false, cookieCount: 0, source: null }
}

export function getVlmConfig(overrides = {}) {
  const apiKey = (overrides.apiKey ?? process.env.BILIBILI_VLM_API_KEY ?? '').trim()
  const baseUrl = (
    overrides.baseUrl ??
    process.env.BILIBILI_VLM_BASE_URL ??
    'https://open.bigmodel.cn/api/paas/v4'
  )
    .trim()
    .replace(/\/+$/, '')
  const model = (overrides.model ?? process.env.BILIBILI_VLM_MODEL ?? 'glm-4v-flash').trim()
  return {
    configured: Boolean(apiKey),
    apiKey,
    baseUrl,
    model,
  }
}

function searchPathDirs(names) {
  const pathEnv = process.env.PATH || ''
  const sep = process.platform === 'win32' ? ';' : ':'
  for (const dir of pathEnv.split(sep)) {
    const trimmed = dir.trim().replace(/^"|"$/g, '')
    if (!trimmed) continue
    for (const name of names) {
      const full = path.join(trimmed, name)
      if (existsSync(full)) return full
    }
  }
  return null
}

export function findBrowserBinary() {
  const envBin = process.env.BILIBILI_BROWSER_BIN?.trim()
  if (envBin && existsSync(envBin)) return envBin

  const candidates = []
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || ''
    candidates.push(
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      path.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
      path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    )
    const found = candidates.find((p) => p && existsSync(p))
    return found || searchPathDirs(['chrome.exe', 'msedge.exe', 'brave.exe'])
  }

  if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    )
    return candidates.find((p) => existsSync(p)) || null
  }

  candidates.push(
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/usr/bin/microsoft-edge',
    '/usr/bin/brave-browser',
  )
  const found = candidates.find((p) => existsSync(p))
  return (
    found ||
    searchPathDirs([
      'google-chrome',
      'google-chrome-stable',
      'chromium',
      'chromium-browser',
      'microsoft-edge',
      'brave-browser',
    ])
  )
}

export function findFfmpegBinary() {
  const envBin = process.env.BILIBILI_FFMPEG_BIN?.trim() || process.env.FFMPEG_BIN?.trim()
  if (envBin && existsSync(envBin)) return envBin

  const home = homedir()
  const ext = process.platform === 'win32' ? '.exe' : ''
  const candidates = [path.join(home, '.local', 'bin', `ffmpeg${ext}`)]

  if (process.platform === 'darwin') {
    candidates.push('/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg')
  } else if (process.platform !== 'win32') {
    candidates.push('/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg')
  }

  const found = candidates.find((p) => p && existsSync(p))
  return found || searchPathDirs([`ffmpeg${ext}`])
}

export function findDrawtextFont() {
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Windows\\Fonts\\consola.ttf',
          'C:\\Windows\\Fonts\\arial.ttf',
          'C:\\Windows\\Fonts\\msyh.ttc',
        ]
      : process.platform === 'darwin'
        ? ['/System/Library/Fonts/Menlo.ttc', '/System/Library/Fonts/Helvetica.ttc']
        : [
            '/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf',
            '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
            '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
            '/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf',
            '/usr/share/fonts/TTF/DejaVuSansMono.ttf',
          ]
  return candidates.find((p) => existsSync(p)) || null
}

export function isAllowedBilibiliHost(hostname) {
  const host = String(hostname || '').toLowerCase()
  for (const allowed of ALLOWED_BILI_HOSTS) {
    if (host === allowed || host.endsWith(`.${allowed}`)) return true
  }
  return false
}

export function sanitizeBilibiliUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim()
  if (!trimmed) return 'https://www.bilibili.com/'
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('无效的 B 站网址。')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`仅允许 http/https 协议：${parsed.protocol}`)
  }
  if (parsed.username || parsed.password || parsed.port || !isAllowedBilibiliHost(parsed.hostname)) {
    throw new Error(`为安全起见，仅允许打开 B 站域名（bilibili.com / b23.tv），拒绝打开：${parsed.hostname}`)
  }
  return parsed.href
}

export function isSubtitleResponseUrl(value) {
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return false
    const host = url.hostname.toLowerCase()
    if (!ALLOWED_SUBTITLE_HOSTS.has(host)) return false
    const pathname = url.pathname.toLowerCase()
    return /^\/bfs\/(?:ai[_-])?subtitle\//.test(pathname) || (pathname.includes('subtitle') && pathname.endsWith('.json'))
  } catch {
    return false
  }
}

export function normalizeSubtitleUrl(raw) {
  let trimmed = String(raw || '').trim()
  if (trimmed.startsWith('//')) trimmed = `https:${trimmed}`
  else if (trimmed.startsWith('http://')) trimmed = `https://${trimmed.slice(7)}`
  return trimmed
}

export function cleanUserAgent(ua) {
  if (!ua || typeof ua !== 'string') return DEFAULT_UA
  return ua.replace(/HeadlessChrome\//g, 'Chrome/')
}
