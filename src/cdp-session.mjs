import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import {
  DEFAULT_UA,
  cleanUserAgent,
  findBrowserBinary,
  getCdpPort,
  getCdpUrl,
  getProfileDir,
  sanitizeBilibiliUrl,
} from './config.mjs'

function withTimeout(promise, ms, label) {
  let timer
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}超时`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export class CdpClient {
  constructor(ws) {
    this.ws = ws
    this.nextId = 1
    this.pending = new Map()
    this.listeners = new Map()
    this.closed = false

    ws.addEventListener('message', (event) => {
      let msg
      try {
        msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'))
      } catch {
        return
      }
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id)
        if (!entry) return
        this.pending.delete(msg.id)
        if (msg.error) {
          entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
        } else {
          entry.resolve(msg.result)
        }
        return
      }
      if (msg.method) {
        const handlers = this.listeners.get(msg.method)
        if (handlers) {
          for (const fn of handlers) {
            try {
              fn(msg.params || {}, msg.sessionId)
            } catch {
              // Ignore listener errors.
            }
          }
        }
      }
    })

    const onClose = () => {
      this.closed = true
      for (const [, entry] of this.pending) {
        entry.reject(new Error('CDP 连接已关闭'))
      }
      this.pending.clear()
    }
    ws.addEventListener('close', onClose)
    ws.addEventListener('error', onClose)
  }

  static async connect(wsUrl, timeoutMs = 5_000) {
    const ws = new WebSocket(wsUrl)
    try {
      await withTimeout(
        new Promise((resolve, reject) => {
          ws.addEventListener('open', () => resolve(), { once: true })
          ws.addEventListener('error', () => reject(new Error(`无法连接 CDP WebSocket: ${wsUrl}`)), { once: true })
        }),
        timeoutMs,
        '连接 CDP',
      )
      return new CdpClient(ws)
    } catch (err) {
      try {
        ws.close()
      } catch {
        // Ignore close error on failed socket.
      }
      throw err
    }
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = 8_000) {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP 已断开，无法执行 ${method}`))
    }
    const id = this.nextId++
    const payload = { id, method, params }
    if (sessionId) payload.sessionId = sessionId
    const promise = new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
    })
    this.ws.send(JSON.stringify(payload))
    return withTimeout(promise, timeoutMs, `CDP ${method}`).catch((err) => {
      this.pending.delete(id)
      throw err
    })
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set())
    this.listeners.get(method).add(fn)
    return () => this.listeners.get(method)?.delete(fn)
  }

  close() {
    this.closed = true
    try {
      this.ws.close()
    } catch {
      // Ignore close error.
    }
  }
}

export async function probeRunningCdp(cdpUrl = getCdpUrl()) {
  try {
    const res = await fetch(`${cdpUrl}/json/version`, {
      signal: AbortSignal.timeout(1_500),
    })
    if (!res.ok) return null
    const data = await res.json()
    if (!data?.webSocketDebuggerUrl) return null
    return {
      wsUrl: data.webSocketDebuggerUrl,
      userAgent: cleanUserAgent(data['User-Agent']),
      browser: data.Browser || '',
    }
  } catch {
    return null
  }
}

async function launchTransientHeadlessBrowser(browserBin, profileDir, timeoutMs = 10_000) {
  mkdirSync(profileDir, { recursive: true })
  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--mute-audio',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-gpu',
    'about:blank',
  ]
  const child = spawn(browserBin, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  })

  let stderrBuf = ''
  const wsUrl = await withTimeout(
    new Promise((resolve, reject) => {
      let settled = false
      const onData = (chunk) => {
        stderrBuf += chunk.toString('utf8')
        const m = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/)
        if (m && !settled) {
          settled = true
          resolve(m[1])
        }
      }
      child.stderr.on('data', onData)
      child.once('error', (err) => {
        if (!settled) {
          settled = true
          reject(new Error(`启动无头浏览器失败：${err.message}`))
        }
      })
      child.once('exit', (code) => {
        if (!settled) {
          settled = true
          reject(
            new Error(
              `无头浏览器提前退出 (code=${code})。若正有普通浏览器窗口占用 ${profileDir}，请关闭后重试或通过 open_bilibili_browser 打开专用窗口。`,
            ),
          )
        }
      })
    }),
    timeoutMs,
    '启动无头浏览器',
  ).catch((err) => {
    try {
      child.kill()
    } catch {
      // Ignore kill error.
    }
    throw err
  })

  const cleanup = async () => {
    try {
      child.kill()
    } catch {
      // Ignore kill error.
    }
    await sleep(100)
  }

  return { wsUrl, child, cleanup }
}

// In-process mutex to serialize transient headless browser launches on the same profile dir.
let transientLock = Promise.resolve()

async function acquireSessionInternal() {
  const profileDir = getProfileDir()
  const running = await probeRunningCdp()
  if (running) {
    const cdp = await CdpClient.connect(running.wsUrl, 4_000)
    return {
      mode: 'attached-cdp',
      cdp,
      userAgent: running.userAgent,
      profileDir,
      cleanup: async () => {
        cdp.close()
      },
    }
  }

  const browserBin = findBrowserBinary()
  if (!browserBin) return null

  const launched = await launchTransientHeadlessBrowser(browserBin, profileDir, 10_000)
  try {
    const cdp = await CdpClient.connect(launched.wsUrl, 4_000)
    let userAgent = DEFAULT_UA
    try {
      const ver = await cdp.send('Browser.getVersion', {}, undefined, 2_000)
      if (ver?.userAgent) userAgent = cleanUserAgent(ver.userAgent)
    } catch {
      // Use default UA.
    }
    return {
      mode: 'transient-headless',
      cdp,
      userAgent,
      profileDir,
      cleanup: async () => {
        try {
          await cdp.send('Browser.close', {}, undefined, 1_500).catch(() => {})
        } finally {
          cdp.close()
          await launched.cleanup()
        }
      },
    }
  } catch (err) {
    await launched.cleanup()
    throw err
  }
}

export async function withBrowserSession(fn) {
  const prev = transientLock
  let release
  transientLock = new Promise((resolve) => {
    release = resolve
  })
  await prev
  let session = null
  try {
    session = await acquireSessionInternal()
    return await fn(session)
  } finally {
    if (session) await session.cleanup().catch(() => {})
    release()
  }
}

export async function readBilibiliCookies(cdp) {
  let cookies = []
  try {
    const res = await cdp.send('Storage.getCookies', {}, undefined, 3_000)
    if (Array.isArray(res?.cookies)) cookies = res.cookies
  } catch {
    let targetId
    try {
      const created = await cdp.send('Target.createTarget', { url: 'about:blank' }, undefined, 3_000)
      targetId = created?.targetId
      const attached = await cdp.send('Target.attachToTarget', { targetId, flatten: true }, undefined, 3_000)
      const sid = attached?.sessionId
      const res = await cdp.send(
        'Network.getCookies',
        { urls: ['https://www.bilibili.com', 'https://api.bilibili.com'] },
        sid,
        3_000,
      )
      if (Array.isArray(res?.cookies)) cookies = res.cookies
    } finally {
      if (targetId) {
        await cdp.send('Target.closeTarget', { targetId }, undefined, 1_500).catch(() => {})
      }
    }
  }

  const nowSec = Date.now() / 1000
  const byName = new Map()
  for (const c of cookies) {
    const domain = String(c?.domain || '').toLowerCase()
    if (domain !== 'bilibili.com' && !domain.endsWith('.bilibili.com')) continue
    if (!c?.name) continue
    if (typeof c.expires === 'number' && c.expires > 0 && c.expires < nowSec) continue
    byName.set(c.name, c.value ?? '')
  }

  const header = Array.from(byName.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ')

  return {
    header,
    hasSessData: Boolean(byName.get('SESSDATA')),
    cookieCount: byName.size,
    source: 'cdp',
  }
}

export async function openBilibiliBrowser({ url = 'https://www.bilibili.com/' } = {}) {
  const targetUrl = sanitizeBilibiliUrl(url)
  const profileDir = getProfileDir()
  const cdpUrl = getCdpUrl()
  const port = getCdpPort()

  const running = await probeRunningCdp(cdpUrl)
  if (running) {
    const cdp = await CdpClient.connect(running.wsUrl, 4_000)
    try {
      const created = await cdp.send('Target.createTarget', { url: targetUrl }, undefined, 4_000)
      if (created?.targetId) {
        await cdp.send('Target.activateTarget', { targetId: created.targetId }, undefined, 2_000).catch(() => {})
      }
      return {
        status: 'opened',
        mode: 'reused-cdp',
        cdpUrl,
        profileDir,
        url: targetUrl,
        message: `已在运行中的 B 站专用浏览器窗口中打开 ${targetUrl}。请在该窗口登录 B 站后重试抓取字幕。`,
      }
    } finally {
      cdp.close()
    }
  }

  const browserBin = findBrowserBinary()
  if (!browserBin) {
    return {
      status: 'browser_unavailable',
      profileDir,
      message:
        '未在本机找到 Chrome/Edge/Chromium/Brave。可通过环境变量 BILIBILI_BROWSER_BIN 指定路径，或直接配置 BILIBILI_SESSDATA 环境变量免浏览器登录。',
    }
  }

  mkdirSync(profileDir, { recursive: true })
  const child = spawn(
    browserBin,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      targetUrl,
    ],
    {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    },
  )
  child.unref()

  let cdpReady = false
  for (let i = 0; i < 16; i++) {
    await sleep(250)
    if (await probeRunningCdp(cdpUrl)) {
      cdpReady = true
      break
    }
  }

  return {
    status: 'opened',
    mode: 'launched-visible',
    cdpUrl,
    cdpReady,
    profileDir,
    browserBin,
    url: targetUrl,
    message: `已打开 B 站专用浏览器窗口（${targetUrl}，用户数据目录：${profileDir}）。请在该窗口登录 B 站，登录后所有 Agent 都将自动复用此登录态。`,
  }
}
