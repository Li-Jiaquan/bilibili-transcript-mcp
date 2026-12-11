# bilibili-transcript-mcp

[English](README.en.md) · [安全问题报告](SECURITY.md)

零第三方依赖（基于 Node.js 22+ 原生 `fetch` 与 `WebSocket`）的跨 Agent B 站字幕与硬字幕流式提取工具。同时提供 **标准 Stdio MCP Server**、**独立 CLI** 与 **跨 Agent Skill**，开箱即可接入 Antigravity、Codex、Claude Code、Claude Desktop、Cursor 等主流 Agent。

## 核心特性

1. **平台字幕极速提取（`fetch_bilibili_transcript`）**
   - **公开字幕免登录直出**：无须任何浏览器或 Cookie，即可直接通过 WBI 接口拉取公开 CC 字幕。
   - **4 种灵活登录态支持**：环境变量 `BILIBILI_SESSDATA` / `BILIBILI_COOKIE`（适合无头服务器/Docker）、本机 Chrome/Edge/Chromium/Brave 持久化 CDP 会话、CDP 页面抓包兜底，以及支持直接传入由 Agent 内置浏览器获取的 `subtitle_url`。
   - 内置 5 分钟本地缓存、`offset`/`max_chars` 分页读取与 `text`/`markdown`/`srt`/`json` 多格式导出。

2. **纯画面硬字幕流式提取（`extract_bilibili_hardsub`）**
   - **流式抽帧**：ffmpeg 通过 CPU 解码可访问的视频流，裁剪字幕区域并保存拼图。部分视频需要登录。
   - **字幕变化检测（默认 `detect_mode="change"`）**：默认每秒分析 2 帧，过滤静态图标和重复画面，每张拼图最多 20 条。可通过 `sampledFrames`、`keptFrames` 和 `reductionPercent` 查看本次采样与筛选结果。时间戳绘制需要字体及 ffmpeg 的 drawtext 支持。
   - **双模式识字**：
     - **零 API Key 模式（默认 `sheets`）**：返回拼图路径，由当前多模态 Agent 直接读图识字。
     - **云端 VLM 自动模式（`vlm`）**：配置 `BILIBILI_VLM_API_KEY` 后，后台自动调用任意 OpenAI 兼容视觉接口输出去重后的纯文本/Markdown/SRT（15 分钟内命中缓存可复用结果）。

3. **专用浏览器登录助手（`open_bilibili_browser`）**
   - 一键打开带持久化目录的本机 Chrome/Edge/Chromium/Brave 窗口登录 B 站（内置域名白名单校验，仅允许 B 站域名）；登录一次后所有 Agent 自动共享登录态。

4. **环境与探针诊断（`check_bilibili_status`）**
   - 一键检查 Node、浏览器、`ffmpeg`、Cookie 来源、VLM 配置、CDP 端口与登录状态，支持 `--probe` 实测。

## 环境要求

- **Node.js >= 22.0.0**（零 `npm install`，无需安装任何第三方依赖包）
- **可选 · `ffmpeg`**（仅在使用 `--hardsub` / `extract_bilibili_hardsub` 提取画面硬字幕时需要）：
  - Windows：`winget install Gyan.FFmpeg`
  - macOS：`brew install ffmpeg`
  - Linux：`sudo apt install ffmpeg` / `sudo pacman -S ffmpeg`
- **可选 · Chrome / Edge / Chromium / Brave**。未配置 Cookie 时，程序会尝试连接本机 CDP 或启动无头浏览器读取 B 站登录态。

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

可用 `node tools/install-skill.mjs --target <空目录>` 指定目标。安装器遇到非空目录或符号链接会退出。升级时请先安装到新目录，核对旧版的本地修改后再切换。

## CLI 使用示例

```bash
# 检查环境，使用 --probe 验证实际登录状态
npm run status
node ./bin/cli.mjs --status --probe

# 提取平台字幕（示例分 P 可能需要登录，返回 login_required 时可先运行 --open-login）
node ./bin/cli.mjs "https://www.bilibili.com/video/BV1nJ411V7bd/?p=103" --max-chars 0 --format markdown

# 无平台字幕时：流式提取画面硬字幕（默认字幕变化检测，不下载视频、零 GPU）
node ./bin/cli.mjs "https://www.bilibili.com/video/BV1G3TDzYEEq/" --hardsub --mode sheets --start 0 --end 300 --json

# 打开专用浏览器登录 B 站（登录一次全 Agent 共享）
node ./bin/cli.mjs --open-login
```

## 可选环境变量

参考 [`.env.example`](./.env.example)。可在启动进程中设置环境变量，也可以复制为 `.env`、取消所需行的注释并运行 `node --env-file=.env ./bin/cli.mjs --status`。如需启用后台云端视觉自动识字，配置以下 3 个环境变量即可（支持智谱 GLM-4V-Flash、硅基流动、通义千问 VL、Gemini OpenAI 兼容接口等）：

```bash
BILIBILI_VLM_BASE_URL=https://open.bigmodel.cn/api/paas/v4
BILIBILI_VLM_API_KEY=your_api_key
BILIBILI_VLM_MODEL=glm-4v-flash
```

## 数据存储与隐私

- **登录态**：`BILIBILI_COOKIE` 优先于 `BILIBILI_SESSDATA`。`--status` 的 `hasSessData` 表示检测到会话 Cookie。使用 `--probe` 发起实时请求，`loggedIn` 为 `null` 表示尚未确认。浏览器优先连接 `BILIBILI_CDP_URL`（默认 `http://127.0.0.1:9222`）。启动浏览器时依次使用 `BILIBILI_PROFILE_DIR`、已存在的 `~/.chrome-cdp` 或 `~/.bilibili-transcript/browser-profile`。如需清除登录态，请在对应浏览器中退出账号。
- **导出**：MCP 的 `save_path` 和自定义 `output_dir` 限于 `BILIBILI_OUTPUT_DIR`，默认目录为 `~/.bilibili-transcript/output`。例如 `save_path: "course/p1.srt"`。仅支持新建 txt、md、srt、json 文件。CLI 的 `--save` 可以直接传本地路径，遇到同名文件会报错。每次抽帧都会在指定父目录下新建独立子目录。
- **缓存**：默认位于 `~/.cache/bili-transcript`，可设置 `BILIBILI_CACHE_DIR`。平台字幕、云端识字和默认拼图分别存放在 `transcript/`、`hardsub-vlm/` 和 `hardsub/`。缓存过期后文件可能仍占用磁盘，停止服务后可按需清理对应文件和拼图目录。签名链接直接获取的字幕跳过平台缓存。
- **云端识字**：配置 API Key 后，`auto` 模式会向所配置的视觉服务发送拼图、时间信息及视频标题，可能产生费用。仅需本地拼图时请显式选择 `--mode sheets`。随后交给 Agent 读图时，数据处理遵循该 Agent 的配置。
- **JSON**：`--json` 或 `format: "json"` 返回完整对象，保存信息在 `saved` 字段中，下一段起点在 `nextStartSec` 中。文本分页使用 `offset` 和 `max_chars`。

## 运行测试

```bash
npm test
```

测试使用模拟接口和临时目录。检测到 ffmpeg 时还会运行本地视频流集成测试。

## 目录结构

```text
├── bin/
│   ├── cli.mjs             # 独立 CLI 入口
│   └── mcp-server.mjs      # 标准 Stdio MCP 服务端（4 个工具）
├── src/
│   ├── config.mjs          # 跨平台路径探测、环境变量与安全域名校验
│   ├── wbi.mjs             # WBI 签名、输入解析、字幕格式化与分页
│   ├── output.mjs          # MCP 导出目录和文件名校验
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
