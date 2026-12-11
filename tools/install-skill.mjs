#!/usr/bin/env node
import {
  copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, rmdirSync,
} from 'node:fs'
import { rename } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('../', import.meta.url))
const usage = '用法: node tools/install-skill.mjs [--claude | --codex | --target <空目录>]'

function parseTarget(args) {
  const folders = { '--claude': '.claude', '--codex': '.codex' }
  if (!args.length || (args.length === 1 && Object.hasOwn(folders, args[0]))) {
    return path.join(homedir(), folders[args[0]] ?? '.agents', 'skills', 'bili-transcript')
  }
  if (args.length === 2 && args[0] === '--target' && args[1].trim() && !args[1].startsWith('-')) {
    return path.resolve(args[1])
  }
  throw new Error(usage)
}

async function finishInstall(stage, target) {
  // A Windows file scanner can briefly hold a handle to a newly copied file.
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(stage, target)
      return
    } catch (err) {
      if (process.platform !== 'win32' || attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err
      if (lstatSync(target, { throwIfNoEntry: false })) throw err
      await delay(50 * (attempt + 1))
    }
  }
}

async function install(target) {
  const existing = lstatSync(target, { throwIfNoEntry: false })
  if (existing && (!existing.isDirectory() || readdirSync(target).length)) {
    throw new Error(`目标已有内容或为链接，请使用新的空目录：${target}`)
  }

  const parent = path.dirname(target)
  mkdirSync(parent, { recursive: true })
  const stage = mkdtempSync(path.join(parent, '.bili-install-'))
  try {
    for (const name of ['SKILL.md', 'package.json', 'LICENSE']) {
      copyFileSync(path.join(repoRoot, name), path.join(stage, name))
    }
    for (const dir of ['bin', 'src']) {
      const source = path.join(repoRoot, dir)
      mkdirSync(path.join(stage, dir))
      for (const file of readdirSync(source, { withFileTypes: true })) {
        if (file.isFile() && file.name.endsWith('.mjs')) {
          copyFileSync(path.join(source, file.name), path.join(stage, dir, file.name))
        }
      }
    }
    // Windows cannot rename a directory over an existing empty directory.
    if (existing) rmdirSync(target)
    await finishInstall(stage, target)
  } catch (error) {
    rmSync(stage, { recursive: true, force: true, maxRetries: 3 })
    if (existing) mkdirSync(target, { recursive: true })
    throw error
  }
  console.log(`已安装独立 Skill 至：${target}`)
}

try {
  const args = process.argv.slice(2)
  if (args[0] === '--help' || args[0] === '-h') {
    console.log(usage + '\n默认安装到 ~/.agents/skills/bili-transcript')
  } else {
    await install(parseTarget(args))
  }
} catch (err) {
  console.error(err.message)
  process.exitCode = 1
}
