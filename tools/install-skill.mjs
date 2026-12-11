#!/usr/bin/env node
import { cpSync, mkdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)

let targetDir = path.join(homedir(), '.agents', 'skills', 'bili-transcript')
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--claude') {
    targetDir = path.join(homedir(), '.claude', 'skills', 'bili-transcript')
  } else if (args[i] === '--codex') {
    targetDir = path.join(homedir(), '.codex', 'skills', 'bili-transcript')
  } else if (args[i] === '--target' && args[i + 1]) {
    targetDir = path.resolve(args[++i])
  } else if (args[i] === '-h' || args[i] === '--help') {
    console.log(
      '用法: node tools/install-skill.mjs [--claude | --codex | --target <DIR>]\n' +
        '默认安装到 ~/.agents/skills/bili-transcript',
    )
    process.exit(0)
  }
}

rmSync(targetDir, { recursive: true, force: true })
mkdirSync(targetDir, { recursive: true })

for (const rel of ['SKILL.md', 'package.json', 'bin', 'src']) {
  cpSync(path.join(repoRoot, rel), path.join(targetDir, rel), { recursive: true })
}

console.log(`已安装独立 Skill 至：${targetDir}`)
