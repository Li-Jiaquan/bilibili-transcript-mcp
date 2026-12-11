---
name: bili-transcript
description: >-
  跨 Agent 通用的 B 站视频字幕提取工具（支持 MCP 与 CLI 双入口）。支持免浏览器直连公开字幕、环境变量 Cookie、
  持久化 Chrome/Edge 登录态及 Agent 内置浏览器 subtitle_url 协作；针对无平台字幕的纯画面硬字幕视频，支持不下载视频、
  零本地 GPU 的 ffmpeg 流式字幕变化检测拼图（零 API Key 时由当前多模态 Agent 直接读图，配置云端视觉 API 后自动后台识字）。
---

# Bili Transcript（通用 B 站字幕与硬字幕工具）

零第三方依赖（Node.js 22+ 原生 `fetch` 与 `WebSocket`），提供 **标准 MCP Server** 与 **独立 CLI** 两种入口，可在 Antigravity、Codex、Claude Code、Cursor 等主流 Agent 中一致使用。

## 推荐使用流程

1. **优先调用 `fetch_bilibili_transcript`（平台 CC/AI 字幕）**：
   - 支持 BV 号、完整视频链接（自动识别 `?p=`）与 `b23.tv` 短链；内置 5 分钟缓存与 `offset`/`max_chars` 分页。
   - 若返回 `login_required`：
     - 桌面端有 Chrome/Edge 时：调用 `open_bilibili_browser` 让用户登录一次即可全局复用；
     - 无头环境/服务器：引导用户配置 `BILIBILI_SESSDATA` 或 `BILIBILI_COOKIE`；
     - 若当前 Agent 具备内置浏览器：也可用内置浏览器在已登录页面获取签名字幕 URL，传入 `subtitle_url` 参数直接解析。
2. **若返回 `no_subtitles`（纯画面硬字幕），改用 `extract_bilibili_hardsub`**：
   - 不下载视频文件、零本地 GPU、无需登录即可直连 480P/360P 视频流；
   - 默认启用 `detect_mode="change"`（2 fps 采样 + 静态 UI 剔除 + 0.5 秒稳定性门控），自动跳过无字幕片头与重复帧，每张拼图纵向包含 20 条带黄色 `[MM:SS]` 时间戳的字幕条；
   - 未配置 `BILIBILI_VLM_API_KEY` 时返回拼图路径，当前多模态 Agent 直接读图（如 `read_file`）整理去重文字；配置 `BILIBILI_VLM_API_KEY` 后后台自动调用云端视觉 API 输出纯文本/Markdown/SRT（带本地缓存，分页不重复扣费）。
   - 长视频建议按 5～10 分钟分段（`start_sec` / `end_sec`）。

## MCP 工具列表

- `fetch_bilibili_transcript`：抓取平台 CC/AI 字幕（支持 `bvid`、`page`、`subtitle_url`、`offset`、`max_chars`、`format`、`save_path`、`no_cache`）
- `extract_bilibili_hardsub`：流式提取纯画面硬字幕（支持 `bvid`、`page`、`mode`、`detect_mode`、`sample_fps`、`start_sec`、`end_sec`、`crop_bottom_ratio`、`crop_y_ratio`、`strips_per_sheet`、`max_sheets`、`format`、`offset`、`max_chars`、`save_path`、`no_cache`）
- `open_bilibili_browser`：打开专用持久化浏览器窗口登录 B 站（仅允许 B 站域名）
- `check_bilibili_status`：检查浏览器、`ffmpeg`、Cookie 来源、VLM 配置与登录态（可选 `probe: true`）

## CLI 调用示例（无 MCP 环境通用）

```bash
# 环境诊断
node ./bin/cli.mjs --status --probe

# 提取平台字幕
node ./bin/cli.mjs "https://www.bilibili.com/video/BV1nJ411V7bd/?p=103" --max-chars 0 --format markdown

# 流式提取画面硬字幕（默认字幕变化检测，省 Token）
node ./bin/cli.mjs "https://www.bilibili.com/video/BV1G3TDzYEEq/" --hardsub --start 0 --end 300 --json

# 打开专用浏览器登录 B 站
node ./bin/cli.mjs --open-login
```

## 状态码约定

- `login_required`：需要登录态（用 `open_bilibili_browser`、`BILIBILI_SESSDATA` 或 `subtitle_url` 解决）。
- `no_subtitles`：已确认无平台字幕，可改用 `extract_bilibili_hardsub` 提取画面硬字幕。
- `rate_limited`：触发 B 站 `-412` / HTTP 412/429 风控，暂停重试并告知用户。
- `dependency_missing`：硬字幕模式缺少 `ffmpeg`，提示用户安装或配置 `BILIBILI_FFMPEG_BIN`。
