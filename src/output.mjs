import { lstatSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

const extensions = new Set(['.txt', '.md', '.srt', '.json'])
const device = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i

export function resolveMcpOutput(input, { directory = false, create = false } = {}) {
  if (input === undefined || input === '') return undefined
  const root = path.resolve(process.env.BILIBILI_OUTPUT_DIR?.trim() || path.join(homedir(), '.bilibili-transcript', 'output'))
  if (typeof input !== 'string' || !input.trim() || /[\0-\x1f]/.test(input)) {
    throw new Error('无效的 MCP 输出路径。')
  }
  const requested = input.trim().replaceAll('\\', '/')
  const target = path.resolve(root, requested)
  const relative = path.relative(root, target)
  const parts = relative ? relative.split(path.sep) : []
  const outside = path.isAbsolute(relative) || parts[0] === '..'
  const unsafePart = parts.some(part => /[. ]$|:/.test(part) || device.test(part))
  if (outside || unsafePart || requested.startsWith('//') || requested.split('/').includes('..')) {
    throw new Error('MCP 输出路径必须位于配置的导出目录内。')
  }
  if (!directory && (!parts.length || !extensions.has(path.extname(target).toLowerCase()))) {
    throw new Error('MCP 仅支持 .txt、.md、.srt、.json 导出。')
  }

  // Check each ancestor before creating the next one. Reject symlinks and Windows junctions.
  let current = root
  if (!directory) parts.pop()
  for (const part of ['', ...parts]) {
    current = path.join(current, part)
    const stat = lstatSync(current, { throwIfNoEntry: false })
    if (stat && !stat.isDirectory()) throw new Error('MCP 输出路径不能经过链接或普通文件。')
    if (!stat && create) mkdirSync(current, { recursive: true, mode: 0o700 })
  }
  if (!directory && lstatSync(target, { throwIfNoEntry: false })) {
    throw new Error('导出文件已存在，请更换文件名。')
  }
  return target
}
