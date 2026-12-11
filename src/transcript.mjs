import { cacheDigest, readCache, writeCache } from './cache.mjs'
import { readBilibiliCookies, withBrowserSession } from './cdp-session.mjs'
import {
  DEFAULT_UA,
  getEnvCookieInfo,
  getPreferredLanguages,
  isSubtitleResponseUrl,
  normalizeSubtitleUrl,
} from './config.mjs'
import {
  extractSubtitleEntries,
  fetchBiliJson,
  keyFromWbiUrl,
  parseVideoInput,
  pickSubtitleTrack,
  renderPlainText,
  wbiSign,
} from './wbi.mjs'

const TRANSCRIPT_CACHE_TTL_MS = 5 * 60 * 1000

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function fetchDirectSubtitleUrl({ subtitleUrl, bvid, page, title, userAgent }) {
  const normalized = normalizeSubtitleUrl(subtitleUrl)
  if (!isSubtitleResponseUrl(normalized)) {
    return {
      status: 'invalid_subtitle_url',
      bvid,
      page,
      diagnostics: ['无效的字幕链接，仅允许 B 站 HTTPS 字幕 CDN。'],
    }
  }
  const res = await fetchBiliJson(normalized, {
    cookieHeader: '',
    referer: `https://www.bilibili.com/video/${bvid}/`,
    userAgent,
    timeoutMs: 10_000,
  })
  if (!res.ok) {
    return {
      status: 'network_error',
      bvid,
      page,
      diagnostics: [`直接拉取字幕文件失败 (HTTP ${res.status})。`],
    }
  }
  const entries = extractSubtitleEntries(res.data)
  if (!entries.length) {
    return {
      status: 'no_subtitles',
      bvid,
      page,
      diagnostics: ['字幕 URL 返回内容为空，未解析到有效条目。'],
    }
  }
  let language = ''
  try {
    language = new URL(normalized).searchParams.get('lan') || ''
  } catch {
    // Ignore.
  }
  return {
    status: 'success',
    method: 'direct-url',
    bvid,
    page,
    totalPages: 1,
    title: title || bvid,
    language,
    loggedIn: null,
    entries,
    plainText: renderPlainText(entries),
    diagnostics: ['已通过传入的字幕 URL 直接拉取并解析字幕。'],
  }
}

async function runStage1Wbi({ bvid, page, videoUrl, cookieInfo, userAgent, hardDeadline, trace, mark }) {
  const remaining = (cap = 6_000) => Math.max(1_500, Math.min(cap, hardDeadline - Date.now()))
  const fetchOpts = { cookieHeader: cookieInfo.header, referer: videoUrl, userAgent }

  mark('stage1:start')
  const [viewRes, navRes] = await Promise.all([
    fetchBiliJson(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, {
      ...fetchOpts,
      timeoutMs: remaining(6_000),
    }),
    fetchBiliJson('https://api.bilibili.com/x/web-interface/nav', {
      ...fetchOpts,
      timeoutMs: remaining(6_000),
    }),
  ])

  const navData = navRes.data?.data
  const loggedIn = typeof navData?.isLogin === 'boolean' ? navData.isLogin : null
  mark(`stage1:view=${viewRes.status},nav=${navRes.status},login=${loggedIn}`)

  if (viewRes.status === 412 || viewRes.status === 429 || navRes.status === 412 || navRes.status === 429) {
    return {
      done: true,
      result: {
        status: 'rate_limited',
        bvid,
        page,
        diagnostics: [`B 站接口触发风控/限流 (view=${viewRes.status}, nav=${navRes.status})。`],
      },
    }
  }

  let title = bvid
  let cid
  let totalPages = 1
  if (viewRes.ok && viewRes.data) {
    if (viewRes.data.code && viewRes.data.code !== 0) {
      return {
        done: true,
        result: {
          status: viewRes.data.code === -412 ? 'rate_limited' : 'capture_failed',
          bvid,
          page,
          diagnostics: [viewRes.data.message || `B 站视频信息接口返回错误码 ${viewRes.data.code}`],
        },
      }
    }
    const vdata = viewRes.data.data
    const pages = Array.isArray(vdata?.pages) ? vdata.pages : []
    totalPages = pages.length || 1
    const pageObj = pages.find((item) => Number(item?.page) === page)
    title =
      pageObj?.part?.trim() && pages.length > 1
        ? `${vdata?.title?.trim() || bvid} - ${pageObj.part.trim()}`
        : pageObj?.part?.trim() || vdata?.title?.trim() || bvid
    const rawCid = Number(pageObj?.cid ?? (page === 1 ? vdata?.cid : undefined))
    if (Number.isSafeInteger(rawCid) && rawCid > 0) cid = rawCid
  }

  if (!cid) {
    return { done: false, title, cid, totalPages, loggedIn, error: '未获取到分 P 的 cid' }
  }

  const imgKey = keyFromWbiUrl(navData?.wbi_img?.img_url)
  const subKey = keyFromWbiUrl(navData?.wbi_img?.sub_url)
  const playerUrl =
    imgKey && subKey
      ? `https://api.bilibili.com/x/player/wbi/v2?${wbiSign({ bvid, cid: String(cid) }, imgKey, subKey)}`
      : `https://api.bilibili.com/x/player/v2?bvid=${encodeURIComponent(bvid)}&cid=${cid}`

  const playerRes = await fetchBiliJson(playerUrl, { ...fetchOpts, timeoutMs: remaining(6_000) })
  mark(`stage1:player=${playerRes.status}`)

  if (playerRes.status === 412 || playerRes.status === 429 || playerRes.data?.code === -412) {
    return {
      done: true,
      result: {
        status: 'rate_limited',
        bvid,
        page,
        title,
        totalPages,
        diagnostics: ['B 站播放器接口触发风控/限流 (-412/429)。'],
      },
    }
  }

  const playerPayload = playerRes.data?.data
  if (!playerPayload || typeof playerPayload !== 'object') {
    return {
      done: false,
      title,
      cid,
      totalPages,
      loggedIn,
      error: `player 接口未返回有效 data (HTTP ${playerRes.status})`,
    }
  }

  const tracks = Array.isArray(playerPayload?.subtitle?.subtitles) ? playerPayload.subtitle.subtitles : []
  const availableLanguages = tracks.map((t) => t?.lan).filter(Boolean)
  const chosen = pickSubtitleTrack(tracks)

  if (chosen?.subtitle_url) {
    const trackUrl = normalizeSubtitleUrl(chosen.subtitle_url)
    const subRes = await fetchBiliJson(trackUrl, {
      cookieHeader: '',
      referer: videoUrl,
      userAgent,
      timeoutMs: remaining(6_000),
    })
    mark(`stage1:sub=${subRes.status}`)
    if (!subRes.ok) {
      return {
        done: true,
        result: {
          status: 'network_error',
          bvid,
          page,
          title,
          totalPages,
          diagnostics: [`字幕文件请求返回 HTTP ${subRes.status}（${trace.join(' -> ')}）。`],
        },
      }
    }
    const entries = extractSubtitleEntries(subRes.data)
    if (entries.length) {
      const method =
        cookieInfo.source === 'env' ? 'env-wbi' : cookieInfo.header ? 'cdp-wbi' : 'public-wbi'
      return {
        done: true,
        result: {
          status: 'success',
          method,
          bvid,
          page,
          totalPages,
          cid,
          title,
          language: chosen.lan || '',
          availableLanguages,
          loggedIn,
          entries,
          plainText: renderPlainText(entries),
          diagnostics: [
            cookieInfo.source === 'env'
              ? '已使用环境变量 Cookie 通过 WBI 接口直连获取字幕。'
              : cookieInfo.header
                ? '已复用持久化浏览器登录态并通过 WBI 接口直连获取字幕。'
                : '已通过公开 WBI 接口直接获取平台字幕（无需登录与浏览器）。',
          ],
        },
      }
    }
  }

  if (Boolean(playerPayload.need_login_subtitle) || !loggedIn) {
    return {
      done: true,
      result: {
        status: 'login_required',
        bvid,
        page,
        totalPages,
        cid,
        title,
        availableLanguages,
        loggedIn,
        diagnostics: [
          '未检测到 B 站登录态或该视频需要登录后查看 AI/CC 字幕。可选方案：(1) 调用 open_bilibili_browser 在本机浏览器登录一次；(2) 设置环境变量 BILIBILI_SESSDATA / BILIBILI_COOKIE；(3) 使用 Agent 内置浏览器获取签名字幕 URL 后通过 subtitle_url 参数传入；(4) 若只需画面硬字幕，可直接调用 extract_bilibili_hardsub（无需登录）。',
        ],
      },
    }
  }

  return {
    done: true,
    result: {
      status: 'no_subtitles',
      bvid,
      page,
      totalPages,
      cid,
      title,
      availableLanguages,
      loggedIn: true,
      diagnostics: ['已确认当前处于 B 站登录态，但该视频没有可用的平台字幕或 AI 字幕。若视频含画面内嵌硬字幕，可调用 extract_bilibili_hardsub。'],
    },
  }
}

async function runStage2CdpIntercept({
  cdp,
  bvid,
  page,
  videoUrl,
  loggedIn,
  userAgent,
  initialTitle,
  initialCid,
  totalPages,
  hardDeadline,
  trace,
  mark,
}) {
  mark('stage2:init')
  const created = await cdp.send('Target.createTarget', { url: 'about:blank' }, undefined, 4_000)
  const targetId = created?.targetId
  if (!targetId) throw new Error('无法创建 CDP 临时标签页')

  let sessionId
  const unsubs = []
  try {
    const attached = await cdp.send('Target.attachToTarget', { targetId, flatten: true }, undefined, 4_000)
    sessionId = attached?.sessionId
    await Promise.all([
      cdp.send('Network.enable', {}, sessionId, 3_000),
      cdp.send('Page.enable', {}, sessionId, 3_000),
      cdp.send('Runtime.enable', {}, sessionId, 3_000),
    ])

    let playerPayload
    let directSubtitlePayload
    let domReadyAt = 0
    const trackedRequests = new Map()
    const pendingBodies = []

    unsubs.push(
      cdp.on('Page.domContentEventFired', (_params, sid) => {
        if (sid === sessionId) domReadyAt = Date.now()
      }),
    )

    unsubs.push(
      cdp.on('Network.responseReceived', (params, sid) => {
        if (sid !== sessionId) return
        const requestId = String(params?.requestId || '')
        const url = String(params?.response?.url || '')
        const status = Number(params?.response?.status || 0)
        if (!requestId || status >= 400) return
        if (url.includes('api.bilibili.com/x/player/') && (url.includes('/player/wbi/v2') || url.includes('/player/v2'))) {
          trackedRequests.set(requestId, { url, kind: 'player' })
        } else if (isSubtitleResponseUrl(url)) {
          trackedRequests.set(requestId, { url, kind: 'subtitle' })
        }
      }),
    )

    unsubs.push(
      cdp.on('Network.loadingFinished', (params, sid) => {
        if (sid !== sessionId) return
        const requestId = String(params?.requestId || '')
        const tracked = trackedRequests.get(requestId)
        if (!tracked) return
        trackedRequests.delete(requestId)
        const task = cdp
          .send('Network.getResponseBody', { requestId }, sessionId, 3_000)
          .then((res) => {
            const text = res?.base64Encoded
              ? Buffer.from(res.body || '', 'base64').toString('utf8')
              : String(res?.body || '')
            const parsed = JSON.parse(text)
            if (tracked.kind === 'player' && parsed?.data && typeof parsed.data === 'object') {
              playerPayload = parsed.data
            } else if (tracked.kind === 'subtitle') {
              let lang = ''
              try {
                lang = new URL(tracked.url).searchParams.get('lan') || ''
              } catch {
                // Ignore.
              }
              directSubtitlePayload = { language: lang, payload: parsed }
            }
          })
          .catch(() => {})
        pendingBodies.push(task)
      }),
    )

    mark('stage2:nav')
    await cdp.send('Page.navigate', { url: videoUrl }, sessionId, 6_000)

    const waitDeadline = Math.min(Date.now() + 10_000, hardDeadline - 2_000)
    while (!directSubtitlePayload && !playerPayload && Date.now() < waitDeadline) {
      if (domReadyAt && Date.now() - domReadyAt > 4_500) break
      await sleep(250)
      if (pendingBodies.length) await Promise.allSettled(pendingBodies.splice(0))
    }
    if (pendingBodies.length) await Promise.allSettled(pendingBodies)

    let title = initialTitle || bvid
    let cid = initialCid
    try {
      const evalRes = await cdp.send(
        'Runtime.evaluate',
        {
          expression: `(() => {
            const vd = window.__INITIAL_STATE__?.videoData;
            const rawTitle = (document.title || '').replace(/_哔哩哔哩_bilibili$/, '').trim();
            if (!vd || typeof vd !== 'object') return { title: rawTitle, cid: undefined, totalPages: 1 };
            const pages = Array.isArray(vd.pages) ? vd.pages : [];
            const p = pages.find((item) => Number(item?.page) === ${page});
            const t = (typeof p?.part === 'string' && p.part.trim() && pages.length > 1)
              ? ((vd.title || '').trim() + ' - ' + p.part.trim())
              : ((typeof p?.part === 'string' && p.part.trim()) || (typeof vd.title === 'string' && vd.title.trim()) || rawTitle);
            const c = Number(p?.cid ?? (${page} === 1 ? vd.cid : undefined));
            return { title: t, cid: Number.isSafeInteger(c) && c > 0 ? c : undefined, totalPages: pages.length || 1 };
          })()`,
          returnByValue: true,
        },
        sessionId,
        2_500,
      )
      const val = evalRes?.result?.value
      if (val?.title) title = val.title
      if (val?.cid) cid = val.cid
      if (val?.totalPages) totalPages = val.totalPages
    } catch {
      // Keep Stage 1 metadata.
    }

    if (directSubtitlePayload) {
      const entries = extractSubtitleEntries(directSubtitlePayload.payload)
      if (entries.length) {
        return {
          status: 'success',
          method: 'cdp-intercept',
          bvid,
          page,
          totalPages,
          cid,
          title,
          language: directSubtitlePayload.language,
          loggedIn,
          entries,
          plainText: renderPlainText(entries),
          diagnostics: ['已通过 CDP 浏览器网络抓包捕获平台字幕。'],
        }
      }
    }

    const tracks = Array.isArray(playerPayload?.subtitle?.subtitles) ? playerPayload.subtitle.subtitles : []
    const chosen = pickSubtitleTrack(tracks)
    if (chosen?.subtitle_url) {
      const subRes = await fetchBiliJson(normalizeSubtitleUrl(chosen.subtitle_url), {
        cookieHeader: '',
        referer: videoUrl,
        userAgent,
        timeoutMs: Math.max(2_000, hardDeadline - Date.now()),
      })
      if (subRes.ok) {
        const entries = extractSubtitleEntries(subRes.data)
        if (entries.length) {
          return {
            status: 'success',
            method: 'cdp-intercept',
            bvid,
            page,
            totalPages,
            cid,
            title,
            language: chosen.lan || '',
            availableLanguages: tracks.map((t) => t?.lan).filter(Boolean),
            loggedIn,
            entries,
            plainText: renderPlainText(entries),
            diagnostics: ['已通过 CDP 捕获播放器响应并拉取平台字幕。'],
          }
        }
      }
    }

    const needLogin = Boolean(playerPayload?.need_login_subtitle) || !loggedIn
    if (needLogin) {
      return {
        status: 'login_required',
        bvid,
        page,
        totalPages,
        cid,
        title,
        loggedIn,
        diagnostics: ['未检测到 B 站登录态或该视频需要登录后查看 AI/CC 字幕。'],
      }
    }

    return {
      status: playerPayload ? 'no_subtitles' : 'capture_failed',
      bvid,
      page,
      totalPages,
      cid,
      title,
      loggedIn,
      diagnostics: [
        playerPayload
          ? '该视频没有可用的平台字幕或 AI 字幕。'
          : `CDP 页面抓包未拦截到字幕数据（${trace.join(' -> ')}）。`,
      ],
    }
  } finally {
    for (const off of unsubs) off()
    await cdp.send('Target.closeTarget', { targetId }, undefined, 2_000).catch(() => {})
  }
}

export async function fetchBilibiliTranscript({
  bvid: rawInput,
  page: explicitPage,
  subtitleUrl,
  timeoutMs = 25_000,
  noCache = false,
} = {}) {
  const { bvid, page } = await parseVideoInput(rawInput, explicitPage)
  if (subtitleUrl && String(subtitleUrl).trim()) {
    return fetchDirectSubtitleUrl({ subtitleUrl, bvid, page, userAgent: DEFAULT_UA })
  }

  function cacheFor(cookieInfo) {
    const key = cacheDigest([bvid, page, getPreferredLanguages(), cookieInfo.source, cookieInfo.header])
    const cached = noCache ? null : readCache('transcript', key)
    return { key, cached }
  }

  const budgetMs = Math.min(Math.max(Number(timeoutMs) || 25_000, 10_000), 60_000)
  const hardDeadline = Date.now() + budgetMs
  const t0 = Date.now()
  const trace = []
  const mark = (step) => trace.push(`${step}@${Date.now() - t0}ms`)
  const videoUrl = `https://www.bilibili.com/video/${bvid}/${page > 1 ? `?p=${page}` : ''}`

  // Fast path: if BILIBILI_COOKIE / BILIBILI_SESSDATA is set, skip launching any browser!
  const envCookie = getEnvCookieInfo()
  if (envCookie.source === 'env') {
    const { key: cacheKey, cached } = cacheFor(envCookie)
    if (cached?.status === 'success') return { ...cached, cached: true }
    mark(`env-cookie:sess=${envCookie.hasSessData}`)
    const stage1 = await runStage1Wbi({
      bvid,
      page,
      videoUrl,
      cookieInfo: envCookie,
      userAgent: DEFAULT_UA,
      hardDeadline,
      trace,
      mark,
    })
    if (stage1.done) {
      const result = { ...stage1.result, trace }
      if (result.status === 'success') writeCache('transcript', cacheKey, result, TRANSCRIPT_CACHE_TTL_MS)
      return result
    }
  }

  let sessionError = null
  const runWithSession = async (session) => {
    let cookieInfo = { header: '', hasSessData: false, cookieCount: 0, source: null }
    const userAgent = session?.userAgent || DEFAULT_UA

    if (session?.cdp) {
      mark(`browser:${session.mode}`)
      try {
        cookieInfo = await readBilibiliCookies(session.cdp)
        mark(`cookies:${cookieInfo.cookieCount},sess=${cookieInfo.hasSessData}`)
      } catch {
        mark('cookies-unavailable')
      }
    }

    const { key: cacheKey, cached } = cacheFor(cookieInfo)
    if (cached?.status === 'success') return { ...cached, cached: true }
    let stage1
    try {
      stage1 = await runStage1Wbi({
        bvid,
        page,
        videoUrl,
        cookieInfo,
        userAgent,
        hardDeadline,
        trace,
        mark,
      })
    } catch (err) {
      const msg = err.name === 'TimeoutError' ? '字幕请求超时' : '字幕接口请求失败'
      mark(`stage1-err:${msg.slice(0, 40)}`)
      stage1 = { done: false, title: bvid, cid: undefined, totalPages: 1, loggedIn: null, error: msg }
    }

    if (stage1.done) {
      const result = { ...stage1.result, trace }
      if (result.status === 'success') writeCache('transcript', cacheKey, result, TRANSCRIPT_CACHE_TTL_MS)
      if (result.status === 'login_required' && sessionError) {
        result.diagnostics.push(`附注（浏览器会话加载失败）：${sessionError}`)
      }
      return result
    }

    if (session?.cdp && hardDeadline - Date.now() > 4_000) {
      const stage2 = await runStage2CdpIntercept({
        cdp: session.cdp,
        bvid,
        page,
        videoUrl,
        loggedIn: stage1.loggedIn,
        userAgent,
        initialTitle: stage1.title,
        initialCid: stage1.cid,
        totalPages: stage1.totalPages || 1,
        hardDeadline,
        trace,
        mark,
      })
      const result = { ...stage2, trace }
      if (result.status === 'success' && cookieInfo.hasSessData) {
        writeCache('transcript', cacheKey, result, TRANSCRIPT_CACHE_TTL_MS)
      }
      return result
    }

    return {
      status: sessionError ? 'browser_unavailable' : 'network_error',
      bvid,
      page,
      title: stage1?.title || bvid,
      diagnostics: [
        stage1?.error || '未能获取 B 站字幕数据',
        ...(sessionError ? [sessionError] : []),
        `轨迹：${trace.join(' -> ')}`,
      ],
      trace,
    }
  }

  try {
    return await withBrowserSession(runWithSession)
  } catch (err) {
    sessionError = err instanceof Error ? err.message : String(err)
    mark(`browser-err:${sessionError.slice(0, 40)}`)
    // Fallback without browser (still succeeds for public CC subtitles).
    return runWithSession(null)
  }
}
