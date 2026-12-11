import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fetchBilibiliTranscript } from '../src/transcript.mjs'
import { checkBilibiliStatus } from '../src/status.mjs'
import { readBilibiliCookies } from '../src/cdp-session.mjs'
import { saveTranscriptToFile } from '../src/wbi.mjs'
import { formatHardsubReply, generateSubtitleSheets } from '../src/hardsub.mjs'

const repo = path.resolve(import.meta.dirname, '..')
const bvid = 'BV1nJ411V7bd'

function setup(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'bili-release-'))
  const previous = {}
  for (const key of Object.keys(process.env)) {
    if (!key.startsWith('BILIBILI_')) continue
    previous[key] = process.env[key]
    delete process.env[key]
  }
  process.env.BILIBILI_CACHE_DIR = path.join(dir, 'cache')
  process.env.BILIBILI_PROFILE_DIR = path.join(dir, 'profile')
  process.env.BILIBILI_OUTPUT_DIR = path.join(dir, 'exports')
  process.env.BILIBILI_COOKIE = 'SESSDATA=fixture-one'
  t.after(() => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('BILIBILI_')) delete process.env[key]
    }
    Object.assign(process.env, previous)
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  return dir
}

function run(script, args, input) {
  // Child processes cannot inherit the parent's fetch mock. A cache miss must fail offline.
  const offline = 'data:text/javascript,' + encodeURIComponent("globalThis.fetch = async () => { throw new Error('offline test') }")
  return spawnSync(process.execPath, ['--import', offline, path.join(repo, script), ...args], {
    env: { ...process.env }, input, encoding: 'utf8', timeout: 10000, maxBuffer: 4 * 1024 * 1024,
  })
}

function tool(args, name = 'fetch_bilibili_transcript') {
  const params = { name, arguments: { bvid, format: 'json', ...args } }
  const request = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params })
  const proc = run('bin/mcp-server.mjs', [], request + '\n')
  assert.equal(proc.status, 0, proc.stderr)
  const { result } = JSON.parse(proc.stdout)
  return { error: result.isError, doc: JSON.parse(result.content[0].text) }
}

function mockPlatform(t, content = 'platform') {
  return t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { hostname, pathname } = new URL(url)
    if (pathname === '/json/version') return new Response(null, { status: 404 })
    assert.equal(options.redirect, 'error')
    if (hostname === 'aisubtitle.hdslb.com') {
      assert.equal(options.headers.Cookie, undefined)
      return Response.json({ body: [{ from: 1, to: 2, content: pathname.endsWith('/direct') ? 'direct' : content }] })
    }
    assert.equal(hostname, 'api.bilibili.com')
    if (pathname.endsWith('/view')) {
      return Response.json({ data: { cid: 12, pages: [{ page: 1, cid: 12 }, { page: 103, cid: 34 }] } })
    }
    if (pathname.endsWith('/nav')) return Response.json({ data: { isLogin: false } })
    const track = { lan: 'zh-cn', subtitle_url: '//aisubtitle.hdslb.com/bfs/ai_subtitle/public' }
    return Response.json({ data: { subtitle: { subtitles: [track] } } })
  })
}

test('installer produces a runnable skill, preserves existing files and rejects malformed targets', t => {
  const dir = setup(t)
  const target = path.join(dir, '技能 空目录')
  mkdirSync(target)
  const install = (...args) => run('tools/install-skill.mjs', args)
  const result = install('--target', target)
  assert.equal(result.status, 0, result.stderr)
  assert.ok(existsSync(path.join(target, 'SKILL.md')))
  const cli = spawnSync(process.execPath, [path.join(target, 'bin', 'cli.mjs'), '--help'], { encoding: 'utf8' })
  assert.equal(cli.status, 0, cli.stderr)
  assert.match(cli.stdout, /--hardsub/)
  const keep = path.join(target, 'keep.txt')
  writeFileSync(keep, 'original')
  assert.equal(install('--target', target).status, 1)
  assert.equal(readFileSync(keep, 'utf8'), 'original')
  assert.equal(install('--target', '--claude').status, 1)
  assert.equal(install('--target').status, 1)
  assert.deepEqual(readdirSync(dir), ['技能 空目录'])
})

test('failed and concurrent extractions leave pre-existing files intact', async t => {
  const outputDir = setup(t)
  mkdirSync(path.join(outputDir, '_tmp_frames'))
  const names = ['_tmp_frames/keep.txt', 'concat.txt', 'sheet_001.jpg']
  for (const name of names) writeFileSync(path.join(outputDir, name), 'original')
  const before = readdirSync(outputDir)
  await Promise.all(['fixed', 'change', 'change'].map(detectMode =>
    assert.rejects(generateSubtitleSheets({ outputDir, detectMode, streamUrls: [], ffmpegBin: 'unused' }), /失败/)
  ))
  assert.deepEqual(readdirSync(outputDir), before)
  for (const name of names) assert.equal(readFileSync(path.join(outputDir, name), 'utf8'), 'original')
})

test('MCP denies traversal, outside paths, device names, alternate streams and directory links', t => {
  const dir = setup(t)
  const root = process.env.BILIBILI_OUTPUT_DIR
  mkdirSync(root)
  const keep = path.join(dir, 'keep.txt')
  writeFileSync(keep, 'original')
  symlinkSync(dir, path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
  for (const save_path of ['../keep.txt', path.join(dir, 'outside.txt'), 'link/escape.txt', 'bad.exe', 'CON.txt', 'x:y.txt']) {
    const res = tool({ save_path })
    assert.equal(res.error, true)
    assert.match(res.doc.diagnostics[0], /MCP/, save_path)
  }
  assert.equal(tool({ output_dir: 'link/escape' }, 'extract_bilibili_hardsub').error, true)
  assert.equal(readFileSync(keep, 'utf8'), 'original')
  assert.equal(existsSync(path.join(dir, 'escape.txt')), false)
})

test('JSON export through MCP is complete and never overwrites an existing file', async t => {
  setup(t)
  const text = '字幕'.repeat(60000)
  mockPlatform(t, text)
  await fetchBilibiliTranscript({ bvid })
  const save_path = 'nested/result.txt'
  const { doc, error } = tool({ save_path })
  assert.equal(error, false, doc.diagnostics?.join(' '))
  assert.equal(doc.saved.path, path.join(process.env.BILIBILI_OUTPUT_DIR, save_path))
  assert.equal(readFileSync(doc.saved.path, 'utf8'), text)
  assert.equal(tool({ save_path }).error, true)
  assert.throws(() => saveTranscriptToFile({ ...doc, plainText: 'replace' }, doc.saved.path), { code: 'EEXIST' })
  const cli = run('bin/cli.mjs', [bvid, '--format', 'json'])
  assert.equal(cli.status, 0, cli.stderr)
  assert.equal(JSON.parse(cli.stdout).plainText, text)
})

test('signed URLs do not leak in errors or contaminate the platform cache', async t => {
  setup(t)
  mockPlatform(t)
  const subtitleUrl = 'https://aisubtitle.hdslb.com/bfs/ai_subtitle/direct?signature=private'
  const direct = await fetchBilibiliTranscript({ bvid, subtitleUrl })
  assert.equal(direct.plainText, 'direct')
  const platform = await fetchBilibiliTranscript({ bvid })
  assert.equal(platform.plainText, 'platform')
  assert.equal(platform.loggedIn, false)
  const invalid = tool({ subtitle_url: 'https://example.invalid/test?signature=private' })
  assert.equal(invalid.doc.status, 'invalid_subtitle_url')
  assert.doesNotMatch(JSON.stringify(invalid), /private/)
})

test('cache isolates cookies, language preferences and cache locations, probe checks actual login', async t => {
  const dir = setup(t)
  const fetch = mockPlatform(t)
  await fetchBilibiliTranscript({ bvid })
  assert.equal((await fetchBilibiliTranscript({ bvid })).cached, true)
  assert.equal(fetch.mock.callCount(), 4)
  process.env.BILIBILI_COOKIE = 'SESSDATA=fixture-two'
  assert.equal((await fetchBilibiliTranscript({ bvid })).cached, undefined)
  process.env.BILIBILI_SUBTITLE_LANGS = 'en'
  assert.equal((await fetchBilibiliTranscript({ bvid })).cached, undefined)
  process.env.BILIBILI_CACHE_DIR = path.join(dir, 'other')
  assert.equal((await fetchBilibiliTranscript({ bvid })).cached, undefined)
  const status = await checkBilibiliStatus()
  assert.equal(status.hasSessData, true)
  assert.equal(status.loggedIn, null)
  assert.equal((await checkBilibiliStatus({ probe: true })).loggedIn, false)
  const cache = path.join(dir, 'cache', 'transcript')
  for (const file of readdirSync(cache)) {
    assert.doesNotMatch(file + readFileSync(path.join(cache, file), 'utf8'), /fixture-|SESSDATA/)
  }
})

test('hardsub JSON supports continuation, sheets and errors', () => {
  for (const status of ['success', 'sheets_ready', 'dependency_missing']) {
    const doc = { status, hasMore: true, nextStartSec: 10, endSec: 10, sheets: [] }
    assert.deepEqual(JSON.parse(formatHardsubReply(doc, { format: 'json' })), doc)
  }
})

test('CDP requests only API cookies and closes its temporary target even on failure', async () => {
  const calls = []
  const cdp = {
    async send(method, params) {
      calls.push(method)
      if (method === 'Target.createTarget') return { targetId: 'target' }
      if (method === 'Target.attachToTarget') return { sessionId: 'session' }
      if (method === 'Network.getCookies') {
        assert.deepEqual(params.urls, ['https://api.bilibili.com/'])
        return { cookies: [
          { domain: '.bilibili.com', name: 'SESSDATA', value: 'fixture' },
          { domain: 'api.bilibili.com', name: 'A', value: 'first' },
          { domain: 'other.bilibili.com', name: 'other', value: 'unrelated' },
          { domain: '.bilibili.com', name: 'old', value: 'expired', expires: 1 },
        ] }
      }
      assert.equal(method, 'Target.closeTarget')
    },
  }
  assert.equal((await readBilibiliCookies(cdp)).header, 'A=first; SESSDATA=fixture')
  assert.equal(calls.at(-1), 'Target.closeTarget')
  const send = cdp.send
  cdp.send = async (method, params) => {
    if (method === 'Network.getCookies') throw new Error('offline')
    return send(method, params)
  }
  await assert.rejects(readBilibiliCookies(cdp), /offline/)
  assert.equal(calls.at(-1), 'Target.closeTarget')
})
