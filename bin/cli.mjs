#!/usr/bin/env node
import { pathToFileURL } from 'node:url'
import { openBilibiliBrowser } from '../src/cdp-session.mjs'
import { DEFAULT_PAGE_CHARS } from '../src/config.mjs'
import { extractBilibiliHardsub, formatHardsubReply } from '../src/hardsub.mjs'
import { checkBilibiliStatus } from '../src/status.mjs'
import { fetchBilibiliTranscript } from '../src/transcript.mjs'
import { formatPaginatedReply, saveTranscriptToFile } from '../src/wbi.mjs'

const HELP = `用法:
  node bin/cli.mjs <BVID|URL> [选项]
  node bin/cli.mjs <BVID|URL> --hardsub [硬字幕选项]
  node bin/cli.mjs --open-login [URL]
  node bin/cli.mjs --status [--probe]

通用选项:
  --page N             指定分 P（从 1 开始，默认读取链接 ?p= 或 1）
  --subtitle-url URL   直接拉取已获取的 B 站签名字幕 JSON URL
  --offset N           分页起始字符偏移量（默认 0）
  --max-chars N        分页返回最大字符数（默认 ${DEFAULT_PAGE_CHARS}；传 0 返回全文）
  --format FMT         输出格式：text | markdown | srt | json（默认 text）
  --save PATH          将完整字幕写入指定路径（按后缀自动选择格式）
  --no-cache           忽略本地缓存，强制重新抓取
  --json               以结构化 JSON 输出完整结果
  --open-login [URL]   打开持久化专用浏览器窗口登录 B 站
  --status             检查本机环境、浏览器、ffmpeg、Cookie 来源与登录态
  --probe              配合 --status 执行一次公开视频字幕抓取探针
  -h, --help           显示帮助

硬字幕流式提取选项（--hardsub，不下载视频文件、零本地 GPU）:
  --hardsub            启用 B 站视频流硬字幕抽帧/识字模式
  --mode MODE          auto（默认）| sheets（仅生成拼图）| vlm（调用云端视觉 API）
  --detect MODE        change（默认，按字幕变化智能截图，省 Token）| fixed（固定间隔截图）
  --sample-fps N       change 模式采样帧率（默认 2）
  --start N            起始秒数（默认 0）
  --end N              结束秒数（可选）
  --interval N         fixed 模式抽帧间隔秒数（默认 2）
  --crop-bottom N      底部裁剪高度占比（默认 0.24；1.0 为全画面）
  --crop-y N           裁剪起点纵坐标占比（0 为顶部，默认贴底）
  --strips N           每张拼图纵向条数（默认 20）
  --max-sheets N       单次最多生成拼图张数（默认 20）
  --out-dir DIR        指定拼图输出目录

环境变量:
  BILIBILI_SESSDATA        B 站 SESSDATA Cookie（可选，免浏览器登录）
  BILIBILI_COOKIE          完整 B 站 Cookie 请求头（可选，优先级高于 SESSDATA）
  BILIBILI_PROFILE_DIR     持久化浏览器用户数据目录
  BILIBILI_CDP_URL         已运行 Chrome CDP 地址（默认 http://127.0.0.1:9222）
  BILIBILI_BROWSER_BIN     指定 Chrome/Edge/Chromium/Brave 可执行文件路径
  BILIBILI_FFMPEG_BIN      指定 ffmpeg 可执行文件路径
  BILIBILI_SUBTITLE_LANGS  字幕语言优先级（默认 zh-hans,zh-cn,zh,zh-tw,ai-zh,en）
  BILIBILI_VLM_API_KEY     云端视觉模型 API Key（配置后 --hardsub 自动识字）
  BILIBILI_VLM_BASE_URL    OpenAI 兼容视觉接口地址（默认 https://open.bigmodel.cn/api/paas/v4）
  BILIBILI_VLM_MODEL       云端视觉模型名（默认 glm-4v-flash）`

function requireArg(argv, index, flag) {
  const value = argv[index]
  if (value === undefined || (value.startsWith('-') && !/^-\d/.test(value))) {
    throw new Error(`参数 ${flag} 缺少取值。`)
  }
  return value
}

function requireNumber(argv, index, flag, { min = -Infinity, max = Infinity, integer = false } = {}) {
  const raw = requireArg(argv, index, flag)
  const num = Number(raw)
  if (!Number.isFinite(num) || (integer && !Number.isInteger(num))) {
    throw new Error(`参数 ${flag} 需要有效${integer ? '整数' : '数字'}，收到：${raw}`)
  }
  if (num < min || num > max) {
    throw new Error(`参数 ${flag} 超出允许范围 [${min}, ${max}]，收到：${num}`)
  }
  return num
}

export function parseArgs(argv) {
  const opts = {
    input: null,
    page: undefined,
    subtitleUrl: undefined,
    offset: 0,
    maxChars: DEFAULT_PAGE_CHARS,
    format: 'text',
    savePath: null,
    noCache: false,
    json: false,
    openLogin: false,
    loginUrl: undefined,
    status: false,
    probe: false,
    help: false,
    hardsub: false,
    mode: 'auto',
    detectMode: 'change',
    sampleFps: 2,
    startSec: 0,
    endSec: undefined,
    intervalSec: 2,
    cropBottomRatio: 0.24,
    cropYRatio: undefined,
    stripsPerSheet: 20,
    maxSheets: 20,
    outDir: undefined,
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') {
      opts.help = true
    } else if (arg === '--json') {
      opts.json = true
    } else if (arg === '--no-cache') {
      opts.noCache = true
    } else if (arg === '--status') {
      opts.status = true
    } else if (arg === '--probe') {
      opts.probe = true
    } else if (arg === '--hardsub') {
      opts.hardsub = true
    } else if (arg === '--subtitle-url') {
      opts.subtitleUrl = requireArg(argv, ++i, '--subtitle-url')
    } else if (arg === '--mode') {
      opts.mode = requireArg(argv, ++i, '--mode').toLowerCase()
    } else if (arg === '--detect') {
      opts.detectMode = requireArg(argv, ++i, '--detect').toLowerCase()
    } else if (arg === '--sample-fps') {
      opts.sampleFps = requireNumber(argv, ++i, '--sample-fps', { min: 0.5, max: 4 })
    } else if (arg === '--start') {
      opts.startSec = requireNumber(argv, ++i, '--start', { min: 0 })
    } else if (arg === '--end') {
      opts.endSec = requireNumber(argv, ++i, '--end', { min: 1 })
    } else if (arg === '--interval') {
      opts.intervalSec = requireNumber(argv, ++i, '--interval', { min: 0.5, max: 30 })
    } else if (arg === '--crop-bottom') {
      opts.cropBottomRatio = requireNumber(argv, ++i, '--crop-bottom', { min: 0.08, max: 1 })
    } else if (arg === '--crop-y') {
      opts.cropYRatio = requireNumber(argv, ++i, '--crop-y', { min: 0, max: 0.92 })
    } else if (arg === '--strips') {
      opts.stripsPerSheet = requireNumber(argv, ++i, '--strips', { min: 4, max: 32, integer: true })
    } else if (arg === '--max-sheets') {
      opts.maxSheets = requireNumber(argv, ++i, '--max-sheets', { min: 1, max: 100, integer: true })
    } else if (arg === '--out-dir') {
      opts.outDir = requireArg(argv, ++i, '--out-dir')
    } else if (arg === '--open-login') {
      opts.openLogin = true
      const next = argv[i + 1]
      if (next && !next.startsWith('-')) {
        opts.loginUrl = next
        i++
      }
    } else if (arg === '--page') {
      opts.page = requireNumber(argv, ++i, '--page', { min: 1, integer: true })
    } else if (arg === '--offset') {
      opts.offset = requireNumber(argv, ++i, '--offset', { min: 0, integer: true })
    } else if (arg === '--max-chars') {
      opts.maxChars = requireNumber(argv, ++i, '--max-chars', { min: 0, integer: true })
    } else if (arg === '--format') {
      opts.format = requireArg(argv, ++i, '--format').toLowerCase()
    } else if (arg === '--save') {
      opts.savePath = requireArg(argv, ++i, '--save')
    } else if (!arg.startsWith('-') && !opts.input) {
      opts.input = arg
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  return opts
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help || (!opts.status && !opts.openLogin && !opts.input)) {
    console.log(HELP)
    process.exit(opts.help ? 0 : 1)
  }

  if (opts.openLogin) {
    const res = await openBilibiliBrowser({ url: opts.loginUrl })
    console.log(opts.json ? JSON.stringify(res, null, 2) : res.message)
    process.exit(res.status === 'opened' ? 0 : 1)
  }

  if (opts.status) {
    const res = await checkBilibiliStatus({ probe: opts.probe })
    console.log(JSON.stringify(res, null, 2))
    process.exit(0)
  }

  if (opts.hardsub) {
    const result = await extractBilibiliHardsub({
      bvid: opts.input,
      page: opts.page,
      mode: opts.mode,
      detectMode: opts.detectMode,
      sampleFps: opts.sampleFps,
      startSec: opts.startSec,
      endSec: opts.endSec,
      intervalSec: opts.intervalSec,
      cropBottomRatio: opts.cropBottomRatio,
      cropYRatio: opts.cropYRatio,
      stripsPerSheet: opts.stripsPerSheet,
      maxSheets: opts.maxSheets,
      outputDir: opts.outDir,
      noCache: opts.noCache,
    })

    if (result.status === 'success' && opts.savePath) {
      const saved = saveTranscriptToFile(result, opts.savePath)
      if (!opts.json) {
        console.error(`[已保存] ${saved.path} (${saved.format}, ${saved.bytes} bytes)`)
      } else {
        result.saved = saved
      }
    }

    const ok = result.status === 'success' || result.status === 'sheets_ready'
    if (opts.json || opts.format === 'json') {
      console.log(JSON.stringify(result, null, 2))
      process.exit(ok ? 0 : 1)
    }

    const effectiveMax = opts.maxChars === 0 ? Number.MAX_SAFE_INTEGER : opts.maxChars
    console.log(formatHardsubReply(result, { offset: opts.offset, maxChars: effectiveMax, format: opts.format }))
    process.exit(ok ? 0 : 1)
  }

  const doc = await fetchBilibiliTranscript({
    bvid: opts.input,
    page: opts.page,
    subtitleUrl: opts.subtitleUrl,
    noCache: opts.noCache,
  })

  if (doc.status === 'success' && opts.savePath) {
    const saved = saveTranscriptToFile(doc, opts.savePath)
    if (!opts.json) {
      console.error(`[已保存] ${saved.path} (${saved.format}, ${saved.bytes} bytes)`)
    } else {
      doc.saved = saved
    }
  }

  if (opts.json || opts.format === 'json') {
    console.log(JSON.stringify(doc, null, 2))
    process.exit(doc.status === 'success' ? 0 : 1)
  }

  const effectiveMax = opts.maxChars === 0 ? Number.MAX_SAFE_INTEGER : opts.maxChars
  const out = formatPaginatedReply(doc, {
    offset: opts.offset,
    maxChars: effectiveMax,
    format: opts.format,
  })
  console.log(out)
  process.exit(doc.status === 'success' ? 0 : 1)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
