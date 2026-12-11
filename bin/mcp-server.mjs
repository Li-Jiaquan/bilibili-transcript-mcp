#!/usr/bin/env node
import readline from 'node:readline'
import { openBilibiliBrowser } from '../src/cdp-session.mjs'
import { DEFAULT_PAGE_CHARS } from '../src/config.mjs'
import { extractBilibiliHardsub, formatHardsubReply } from '../src/hardsub.mjs'
import { checkBilibiliStatus } from '../src/status.mjs'
import { fetchBilibiliTranscript } from '../src/transcript.mjs'
import { formatPaginatedReply, saveTranscriptToFile } from '../src/wbi.mjs'

const SERVER_INFO = {
  name: 'bilibili-transcript',
  version: '1.0.0',
}

const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05'])

const TOOLS = [
  {
    name: 'fetch_bilibili_transcript',
    description:
      '抓取 B 站视频的平台字幕（含 CC 字幕与 AI 字幕），支持分页读取与多格式导出。支持免浏览器公开直连、环境变量 Cookie、本机持久化 Chrome/Edge 登录态，以及接收由 Agent 内置浏览器获取的 subtitle_url。若返回 no_subtitles 且视频含画面硬字幕，可改用 extract_bilibili_hardsub。',
    inputSchema: {
      type: 'object',
      properties: {
        bvid: {
          type: 'string',
          description: 'B 站视频 BV 号或完整链接（支持含 ?p= 的链接与 b23.tv 短链），例如 BV1nJ411V7bd。',
        },
        page: {
          type: 'integer',
          minimum: 1,
          description: '分 P 编号（从 1 开始）；不传则优先使用链接中的 ?p=，默认 1。',
        },
        subtitle_url: {
          type: 'string',
          description: '可选：由 Agent 内置浏览器或外部会话获取的 B 站签名字幕 JSON URL，传入后直接拉取并解析。',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          default: 0,
          description: '分页读取起始字符偏移量，默认 0。',
        },
        max_chars: {
          type: 'integer',
          minimum: 1,
          default: DEFAULT_PAGE_CHARS,
          description: `本次最多返回字符数，默认 ${DEFAULT_PAGE_CHARS}。`,
        },
        format: {
          type: 'string',
          enum: ['text', 'markdown', 'srt', 'json'],
          default: 'text',
          description: '输出格式：text（纯文本）、markdown（带时间戳）、srt（字幕文件格式）或 json（完整结构化数据）。',
        },
        save_path: {
          type: 'string',
          description: '可选：将完整字幕同步保存到指定本地文件路径（根据后缀自动选择 txt/md/srt/json 格式）。',
        },
        no_cache: {
          type: 'boolean',
          default: false,
          description: '是否跳过 5 分钟本地缓存强制重新抓取，默认 false。',
        },
      },
      required: ['bvid'],
    },
  },
  {
    name: 'extract_bilibili_hardsub',
    description:
      '针对无平台字幕的 B 站视频，不下载视频文件、零本地 GPU，无需登录即可通过 ffmpeg 流式抽帧并默认按「字幕变化检测」自动跳过无字幕片头与重复帧，极大节省多模态 Token；裁剪底部硬字幕区拼成带时间戳的长图。未配置云端视觉 API Key 时（sheets 模式）返回拼图路径由当前多模态 Agent 直接读图识字；配置 BILIBILI_VLM_API_KEY 后（vlm 模式）自动调用云端视觉模型输出去重后的字幕文本/SRT（支持本地缓存与分页）。',
    inputSchema: {
      type: 'object',
      properties: {
        bvid: {
          type: 'string',
          description: 'B 站视频 BV 号或完整链接（支持 ?p= 与 b23.tv 短链）。',
        },
        page: {
          type: 'integer',
          minimum: 1,
          description: '分 P 编号（从 1 开始）；不传则优先使用链接中的 ?p=，默认 1。',
        },
        mode: {
          type: 'string',
          enum: ['auto', 'sheets', 'vlm'],
          default: 'auto',
          description: 'auto（配了 BILIBILI_VLM_API_KEY 自动走 vlm，否则走 sheets 拼图）、sheets（仅流式生成字幕拼图）或 vlm（强制走云端视觉 API）。',
        },
        detect_mode: {
          type: 'string',
          enum: ['change', 'fixed'],
          default: 'change',
          description: '帧筛选策略：change（默认，按字幕笔画变化智能截图，省 Token）或 fixed（按固定间隔 interval_sec 均匀截图）。',
        },
        sample_fps: {
          type: 'number',
          minimum: 0.5,
          maximum: 4,
          default: 2,
          description: 'change 模式下的流式分析采样帧率，默认 2（每 0.5 秒检测一次变化）。',
        },
        start_sec: {
          type: 'number',
          minimum: 0,
          default: 0,
          description: '流式抽帧起始秒数，默认 0（超长视频分段续读时使用）。',
        },
        end_sec: {
          type: 'number',
          minimum: 1,
          description: '流式抽帧结束秒数（可选，默认自动覆盖至视频结尾或单次上限）。',
        },
        interval_sec: {
          type: 'number',
          minimum: 0.5,
          default: 2,
          description: 'fixed 模式下的固定抽帧间隔秒数，默认 2 秒/帧。',
        },
        crop_bottom_ratio: {
          type: 'number',
          minimum: 0.08,
          maximum: 1,
          default: 0.24,
          description: '裁剪高度占比，默认 0.24（画面底部 24% 字幕区）；传 1.0 可截取全画面（如 PPT/代码）。',
        },
        crop_y_ratio: {
          type: 'number',
          minimum: 0,
          maximum: 0.92,
          description: '可选：裁剪区域起始纵坐标占比（0 为顶部），默认自动贴底。',
        },
        strips_per_sheet: {
          type: 'integer',
          minimum: 4,
          maximum: 32,
          default: 20,
          description: '每张拼图纵向拼接的字幕条数量，默认 20。',
        },
        max_sheets: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          default: 20,
          description: '单次最多生成的拼图张数，默认 20（超出时返回 nextStartSec 分段继续）。',
        },
        output_dir: {
          type: 'string',
          description: '可选：自定义拼图输出目录。',
        },
        format: {
          type: 'string',
          enum: ['text', 'markdown', 'srt', 'json'],
          default: 'text',
          description: 'vlm 模式下的输出格式，默认 text。',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          default: 0,
          description: 'vlm 模式下的分页起始字符偏移量（命中本地缓存不重复扣费）。',
        },
        max_chars: {
          type: 'integer',
          minimum: 1,
          default: DEFAULT_PAGE_CHARS,
          description: `vlm 模式下的分页最大字符数，默认 ${DEFAULT_PAGE_CHARS}。`,
        },
        save_path: {
          type: 'string',
          description: '可选（vlm 模式）：将识别出的完整字幕保存到本地文件。',
        },
        no_cache: {
          type: 'boolean',
          default: false,
          description: '是否跳过 VLM 本地缓存强制重新识别，默认 false。',
        },
      },
      required: ['bvid'],
    },
  },
  {
    name: 'open_bilibili_browser',
    description:
      '打开专用的持久化 Chrome/Edge/Chromium/Brave 浏览器窗口进入 B 站（仅允许打开 bilibili.com / b23.tv）。当字幕提示 login_required 时调用；登录一次后所有 Agent 共享登录态。',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          default: 'https://www.bilibili.com/',
          description: '要打开的 B 站网址，默认 https://www.bilibili.com/。',
        },
      },
    },
  },
  {
    name: 'check_bilibili_status',
    description:
      '检查本机 B 站字幕抓取环境状态（Node、浏览器、ffmpeg、Cookie 来源、VLM 配置、CDP 端口与登录态），可选执行一次公开视频探针测试。',
    inputSchema: {
      type: 'object',
      properties: {
        probe: {
          type: 'boolean',
          default: false,
          description: '是否同时对公开测试视频执行一次完整字幕抓取探测，默认 false。',
        },
      },
    },
  },
]

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n')
}

function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function sendError(id, code, message, data) {
  const err = { code, message }
  if (data !== undefined) err.data = data
  send({ jsonrpc: '2.0', id, error: err })
}

async function handleToolCall(name, args = {}) {
  if (name === 'open_bilibili_browser') {
    const res = await openBilibiliBrowser({
      url: typeof args.url === 'string' ? args.url : undefined,
    })
    return {
      content: [{ type: 'text', text: res.message || JSON.stringify(res, null, 2) }],
      isError: res.status !== 'opened',
    }
  }

  if (name === 'check_bilibili_status') {
    const res = await checkBilibiliStatus({ probe: args.probe === true })
    return {
      content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      isError: false,
    }
  }

  if (name === 'fetch_bilibili_transcript') {
    const bvid = typeof args.bvid === 'string' ? args.bvid.trim() : ''
    if (!bvid) {
      return {
        content: [{ type: 'text', text: '抓取失败：缺少必填参数 bvid。' }],
        isError: true,
      }
    }
    const page = Number.isInteger(args.page) && args.page >= 1 ? args.page : undefined
    const subtitleUrl = typeof args.subtitle_url === 'string' && args.subtitle_url.trim() ? args.subtitle_url.trim() : undefined
    const offset = Number.isInteger(args.offset) && args.offset >= 0 ? args.offset : 0
    const maxChars = Number.isInteger(args.max_chars) && args.max_chars >= 1 ? args.max_chars : DEFAULT_PAGE_CHARS
    const format = ['text', 'markdown', 'srt', 'json'].includes(args.format) ? args.format : 'text'
    const noCache = args.no_cache === true

    const doc = await fetchBilibiliTranscript({ bvid, page, subtitleUrl, noCache })
    if (doc.status !== 'success') {
      const text = formatPaginatedReply(doc)
      return {
        content: [{ type: 'text', text }],
        isError: true,
      }
    }

    let savedNote = ''
    if (typeof args.save_path === 'string' && args.save_path.trim()) {
      const saved = saveTranscriptToFile(doc, args.save_path.trim())
      savedNote = `\n\n[已保存完整字幕至 ${saved.path}（格式：${saved.format}，${saved.bytes} 字节）]`
    }

    const text = formatPaginatedReply(doc, { offset, maxChars, format }) + savedNote
    return {
      content: [{ type: 'text', text }],
      isError: false,
    }
  }

  if (name === 'extract_bilibili_hardsub') {
    const bvid = typeof args.bvid === 'string' ? args.bvid.trim() : ''
    if (!bvid) {
      return {
        content: [{ type: 'text', text: '硬字幕提取失败：缺少必填参数 bvid。' }],
        isError: true,
      }
    }
    const result = await extractBilibiliHardsub({
      bvid,
      page: Number.isInteger(args.page) && args.page >= 1 ? args.page : undefined,
      mode: ['auto', 'sheets', 'vlm'].includes(args.mode) ? args.mode : 'auto',
      detectMode: ['change', 'fixed'].includes(args.detect_mode) ? args.detect_mode : 'change',
      sampleFps: typeof args.sample_fps === 'number' ? args.sample_fps : 2,
      startSec: typeof args.start_sec === 'number' ? args.start_sec : 0,
      endSec: typeof args.end_sec === 'number' ? args.end_sec : undefined,
      intervalSec: typeof args.interval_sec === 'number' ? args.interval_sec : 2,
      cropBottomRatio: typeof args.crop_bottom_ratio === 'number' ? args.crop_bottom_ratio : 0.24,
      cropYRatio: typeof args.crop_y_ratio === 'number' ? args.crop_y_ratio : undefined,
      stripsPerSheet: Number.isInteger(args.strips_per_sheet) ? args.strips_per_sheet : 20,
      maxSheets: Number.isInteger(args.max_sheets) ? args.max_sheets : 20,
      outputDir: typeof args.output_dir === 'string' && args.output_dir.trim() ? args.output_dir.trim() : undefined,
      noCache: args.no_cache === true,
    })

    let savedNote = ''
    if (result.status === 'success' && typeof args.save_path === 'string' && args.save_path.trim()) {
      const saved = saveTranscriptToFile(result, args.save_path.trim())
      savedNote = `\n\n[已保存完整硬字幕至 ${saved.path}（格式：${saved.format}，${saved.bytes} 字节）]`
    }

    const format = ['text', 'markdown', 'srt', 'json'].includes(args.format) ? args.format : 'text'
    const offset = Number.isInteger(args.offset) && args.offset >= 0 ? args.offset : 0
    const maxChars = Number.isInteger(args.max_chars) && args.max_chars >= 1 ? args.max_chars : DEFAULT_PAGE_CHARS
    const text = formatHardsubReply(result, { offset, maxChars, format }) + savedNote
    const ok = result.status === 'success' || result.status === 'sheets_ready'
    return {
      content: [{ type: 'text', text }],
      isError: !ok,
    }
  }

  throw Object.assign(new Error(`未知工具：${name}`), { rpcCode: -32601 })
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return
  const { id, method, params } = msg
  const isNotification = id === undefined || id === null

  try {
    if (method === 'initialize') {
      const clientVersion = typeof params?.protocolVersion === 'string' ? params.protocolVersion : ''
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(clientVersion) ? clientVersion : '2024-11-05'
      if (!isNotification) {
        sendResult(id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        })
      }
      return
    }

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return
    }

    if (method === 'ping') {
      if (!isNotification) sendResult(id, {})
      return
    }

    if (method === 'tools/list') {
      if (!isNotification) sendResult(id, { tools: TOOLS })
      return
    }

    if (method === 'tools/call') {
      const toolName = params?.name
      const toolArgs = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {}
      const result = await handleToolCall(toolName, toolArgs)
      if (!isNotification) sendResult(id, result)
      return
    }

    if (!isNotification) {
      sendError(id, -32601, `Method not found: ${method}`)
    }
  } catch (err) {
    if (!isNotification) {
      const code = typeof err?.rpcCode === 'number' ? err.rpcCode : -32603
      const message = err instanceof Error ? err.message : String(err)
      sendError(id, code, message)
    }
  }
}

let inFlight = 0
let stdinEnded = false

function maybeExit() {
  if (stdinEnded && inFlight === 0) {
    process.exit(0)
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
})

rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch (err) {
    sendError(null, -32700, `Parse error: ${err instanceof Error ? err.message : String(err)}`)
    return
  }
  inFlight++
  void handleMessage(parsed).finally(() => {
    inFlight--
    maybeExit()
  })
})

rl.on('close', () => {
  stdinEnded = true
  maybeExit()
})
