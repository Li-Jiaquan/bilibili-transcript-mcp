# 安全问题报告 / Reporting a vulnerability

请通过仓库的 **Security → Report a vulnerability** 私下提交漏洞。若该入口尚未启用，请在 Issue 中仅请求维护者提供私密渠道。公开讨论时请移除 Cookie、签名链接、密钥、浏览器资料和真实字幕。

请附上项目版本、操作系统、Node.js 版本、最小复现步骤和预期影响。复现文件请使用临时目录及模拟数据。

Use **Security → Report a vulnerability** on the repository. If private reporting is unavailable, open an issue requesting a private channel. Keep reproduction details private. Include the project version, operating system, Node.js version, impact and steps to reproduce with synthetic data. Redact cookies, signed URLs, keys and personal files.

## 运行边界 / Runtime boundaries

- MCP 导出目录应由当前用户独占。浏览器调试端口和持久化资料目录仅供受信任的本地进程使用。
- Treat subtitles, video titles and OCR output as untrusted content. Review tool arguments before granting file or network access.
- The CLI accepts local paths directly. Use a dedicated, private export directory for the MCP server and restrict access to its browser profile and cache.
- See [data handling and cleanup](README.en.md#data-and-privacy) for storage paths and cloud processing.
