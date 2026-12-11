# bilibili-transcript-mcp

零第三方依赖（基于 Node.js 22+ 原生 `fetch` 与 `WebSocket`）的跨 Agent B 站字幕与硬字幕流式提取工具。同时提供 **标准 Stdio MCP Server**、**独立 CLI** 与 **跨 Agent Skill**，开箱即可接入 Antigravity、Codex、Claude Code、Claude Desktop、Cursor 等主流 Agent。

## 核心特性

1. **平台字幕极速提取（`fetch_bilibili_transcript`）**
   - **公开字幕免登录直出**：无须任何浏览器或 Cookie，即可直接通过 WBI 接口拉取公开 CC 字幕。
   - **4 种灵活登录态支持**：环境变量 `BILIBILI_SESSDATA` / `BILIBILI_COOKIE`（适合无头服务器/Docker）、本机 Chrome/Edge/Chromium/Brave 持久化 CDP 会话、CDP 页面抓包兜底，以及支持直接传入由 Agent 内置浏览器获取的 `subtitle_url`。
   - 内置 5 分钟本地缓存、`offset`/`max_chars` 分页读取与 `text`/`markdown`/`srt`/`json` 多格式导出。

2. **纯画面硬字幕流式提取（`extract_bilibili_hardsub`）**
   - **不下载/不保存视频文件、零本地 GPU、无需登录即可用**：直连 B 站 480P/360P 视频流，由 `ffmpeg` 纯 CPU 流式抽帧并裁剪底部字幕区。
   - **默认字幕变化智能检测（`detect_mode="change"`）**：`2 fps` 流式灰度分析 + 自动剔除静态 UI/水印 + 0.5 秒稳定性门控，自动跳过无字幕片头与重复帧，仅把发生变化的字幕条按每张 20 条纵向拼成带黄色 `[MM:SS]` 时间戳的长图，相比固定间隔抽帧可减少 **60%–80% 图片与 Token 消耗**。
   - **双模式识字**：
     - **零 API Key 模式（默认 `sheets`）**：返回拼图路径，由当前多模态 Agent 直接读图识字。
     - **云端 VLM 自动模式（`vlm`）**：配置 `BILIBILI_VLM_API_KEY` 后，后台自动调用任意 OpenAI 兼容视觉接口输出去重后的纯文本/Markdown/SRT（支持 15 分钟本地缓存，分页翻页不重复扣费）。

3. **专用浏览器登录助手（`open_bilibili_browser`）**
   - 一键打开带持久化目录的本机 Chrome/Edge/Chromium/Brave 窗口登录 B 站（内置域名白名单校验，仅允许 B 站域名）；登录一次后所有 Agent 自动共享登录态。

4. **环境与探针诊断（`check_bilibili_status`）**
   - 一键检查 Node、浏览器、`ffmpeg`、Cookie 来源、VLM 配置、CDP 端口与登录状态，支持 `--probe` 实测。

## 环境要求

- **Node.js >= 22.0.0**（零 `npm install`，无需安装任何第三方依赖包）
- **可选 · `ffmpeg`**（仅在使用 `--hardsub` / `extract_bilibili_hardsub` 提取画面硬字幕时需要）：
  - Windows：`winget install Gyan.FFmpeg` 或使用 `uv run --with imageio-ffmpeg` 导出至 `%USERPROFILE%\.local\bin\ffmpeg.exe`
  - macOS：`brew install ffmpeg`
  - Linux：`sudo apt install ffmpeg` / `sudo pacman -S ffmpeg`
- **可选 · Chrome / Edge / Chromium / Brave**（仅当需要通过 `open_bilibili_browser` 获取需要登录的 B 站 AI 字幕时使用；若已配置 `BILIBILI_SESSDATA` 则无需浏览器）

## 快速接入 MCP

克隆仓库后，无需 `npm install`，直接在任意支持 Stdio MCP 的客户端配置中指向 `bin/mcp-server.mjs`：

### Antigravity / Claude Desktop / Cursor / Claude Code

```json
{
  "mcpServers": {
    "bilibili-transcript": {
      "command": "node",
      "args": ["/path/to/bilibili-transcript-mcp/bin/mcp-server.mjs"]
    }
  }
}
```

### Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.bilibili-transcript]
command = "node"
args = ["/path/to/bilibili-transcript-mcp/bin/mcp-server.mjs"]
tool_timeout_sec = 120
```

### 安装为跨 Agent Skill（可选）

```bash
# 默认安装到 ~/.agents/skills/bili-transcript（Antigravity / Codex 通用）
npm run install-skill

# 安装到 Claude Code 技能目录（~/.claude/skills/bili-transcript）
node ./tools/install-skill.mjs --claude
```

## CLI 使用示例

```bash
# 检查运行环境与登录态
npm run status

# 提取平台字幕（支持 BV 号、完整链接、?p= 分P、b23.tv 短链）
node ./bin/cli.mjs "https://www.bilibili.com/video/BV1nJ411V7bd/?p=103" --max-chars 0 --format markdown

# 无平台字幕时：流式提取画面硬字幕（默认字幕变化检测，不下载视频、零 GPU）
node ./bin/cli.mjs "https://www.bilibili.com/video/BV1G3TDzYEEq/" --hardsub --start 0 --end 300 --json

# 打开专用浏览器登录 B 站（登录一次全 Agent 共享）
node ./bin/cli.mjs --open-login
```

## 可选环境变量

参考 [`.env.example`](./.env.example)。如需启用后台云端视觉自动识字，配置以下 3 个环境变量即可（支持智谱 GLM-4V-Flash、硅基流动、通义千问 VL、Gemini OpenAI 兼容接口等）：

```bash
BILIBILI_VLM_BASE_URL=https://open.bigmodel.cn/api/paas/v4
BILIBILI_VLM_API_KEY=your_api_key
BILIBILI_VLM_MODEL=glm-4v-flash
```

## 运行测试

```bash
npm test
```

## 目录结构

```text
├── bin/
│   ├── cli.mjs             # 独立 CLI 入口
│   └── mcp-server.mjs      # 标准 Stdio MCP 服务端（4 个工具）
├── src/
│   ├── config.mjs          # 跨平台路径探测、环境变量与安全域名校验
│   ├── wbi.mjs             # WBI 签名、输入解析、字幕格式化与分页
│   ├── cache.mjs           # 内存 + 磁盘 TTL 缓存
│   ├── cdp-session.mjs     # 互斥串行化的持久化浏览器 CDP 会话管理
│   ├── transcript.mjs      # 平台字幕抓取（直连 URL / WBI / CDP 抓包）
│   ├── change-detector.mjs # 纯函数字幕变化检测算法（静态 UI 剔除 + 稳定性门控）
│   ├── hardsub.mjs         # 流式硬字幕抽帧拼图与云端 VLM 识字
│   └── status.mjs          # 环境与探针诊断
├── tools/
│   └── install-skill.mjs   # 跨平台一键安装 Skill 脚本
├── test/                   # 基于 Node 22 原生 node:test 的单元测试与 MCP 集成测试
├── SKILL.md                # 跨 Agent 技能说明
└── LICENSE                 # MIT License
```

## 免责声明

本项目仅供个人学习、研究与无障碍辅助阅读使用。请遵守相关平台的服务条款与内容创作者的版权规范，勿用于批量抓取或任何商业侵权用途。
