import { existsSync } from 'node:fs'
import { probeRunningCdp, readBilibiliCookies, withBrowserSession } from './cdp-session.mjs'
import {
  PROBE_BVID,
  PROBE_PAGE,
  findBrowserBinary,
  findFfmpegBinary,
  getCdpOrigin,
  getCdpUrl,
  getEnvCookieInfo,
  getProfileDir,
  getVlmConfig,
} from './config.mjs'
import { fetchBilibiliTranscript } from './transcript.mjs'

export async function checkBilibiliStatus({ probe = false } = {}) {
  const browserBin = findBrowserBinary()
  const ffmpegBin = findFfmpegBinary()
  const vlm = getVlmConfig()
  const envCookie = getEnvCookieInfo()
  const profileDir = getProfileDir()
  const cdpUrl = getCdpUrl()
  const runningCdp = await probeRunningCdp(cdpUrl)

  const report = {
    nodeVersion: process.version,
    platform: process.platform,
    browserBin,
    ffmpegBin,
    vlmConfigured: vlm.configured,
    vlmModel: vlm.configured ? vlm.model : null,
    cookieSource: envCookie.source,
    profileDir,
    profileExists: existsSync(profileDir),
    cdpUrl: getCdpOrigin(),
    cdpRunning: Boolean(runningCdp),
    hasSessData: envCookie.hasSessData,
    loggedIn: null,
    cookieCount: envCookie.cookieCount,
    probeResult: null,
  }

  if (envCookie.source !== 'env') {
    try {
      await withBrowserSession(async (session) => {
        if (session?.cdp) {
          const cookies = await readBilibiliCookies(session.cdp)
          report.hasSessData = cookies.hasSessData
          report.cookieCount = cookies.cookieCount
          report.cookieSource = cookies.hasSessData ? 'cdp' : null
        }
      })
    } catch (err) {
      report.sessionError = err instanceof Error ? err.message : String(err)
    }
  }

  if (probe) {
    const res = await fetchBilibiliTranscript({ bvid: PROBE_BVID, page: PROBE_PAGE, timeoutMs: 25_000, noCache: true })
    report.loggedIn = res.loggedIn ?? null
    report.probeResult = {
      status: res.status,
      method: res.method,
      title: res.title,
      language: res.language,
      entryCount: Array.isArray(res.entries) ? res.entries.length : 0,
      diagnostics: res.diagnostics,
    }
  }

  return report
}
