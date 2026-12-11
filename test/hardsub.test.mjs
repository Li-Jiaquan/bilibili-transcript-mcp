import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { findFfmpegBinary } from '../src/config.mjs'
import { extractBilibiliHardsub, generateSubtitleSheets } from '../src/hardsub.mjs'

const ffmpegBin = findFfmpegBinary()

test('ffmpeg renders concurrent sheets and VLM caching respects extraction settings', {
  skip: !ffmpegBin && 'ffmpeg unavailable', timeout: 60000,
}, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'bili-frames-'))
  // Preserve Windows' case-insensitive environment lookup for Path/PATH.
  const previous = {
    BILIBILI_CACHE_DIR: process.env.BILIBILI_CACHE_DIR,
    BILIBILI_COOKIE: process.env.BILIBILI_COOKIE,
  }
  process.env.BILIBILI_CACHE_DIR = path.join(root, 'cache')
  process.env.BILIBILI_COOKIE = 'SESSDATA=fixture'
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })

  const clip = spawnSync(ffmpegBin, [
    '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=480x270:rate=12:duration=4',
    '-an', '-c:v', 'mpeg4', '-f', 'mpegts', 'pipe:1',
  ], { windowsHide: true, maxBuffer: 4000000 })
  assert.equal(clip.status, 0, clip.stderr.toString())
  const server = createServer((_req, res) => {
    res.setHeader('Content-Type', 'video/mp2t')
    res.end(clip.stdout)
  })
  await new Promise((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => server.close())
  const video = 'http://127.0.0.1:' + server.address().port + '/sample.ts'
  const options = { outputDir: root, duration: 4, streamUrls: [video], stripsPerSheet: 4 }
  const [first, second, fixed] = await Promise.all(['change', 'change', 'fixed'].map(detectMode =>
    generateSubtitleSheets({ ...options, detectMode })
  ))
  assert.equal(new Set([first.outputDir, second.outputDir, fixed.outputDir]).size, 3)
  assert.equal(first.sampledFrames, 8)
  for (const result of [first, second, fixed]) {
    assert.ok(result.sheets.length > 0)
    assert.ok(result.sheets.every(sheet => existsSync(sheet.path)))
    assert.ok(!existsSync(path.join(result.outputDir, '_tmp_frames')))
    assert.ok(!existsSync(path.join(result.outputDir, 'concat.txt')))
  }

  let calls = 0
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const { pathname, hostname } = new URL(url)
    if (pathname.endsWith('/view')) return Response.json({ data: { cid: 123, duration: 4 } })
    if (pathname.endsWith('/nav')) return Response.json({ data: { isLogin: false } })
    if (pathname.endsWith('/playurl')) return Response.json({ data: { durl: [{ url: video }] } })
    assert.equal(hostname, 'vision.invalid')
    assert.equal(init.method, 'POST')
    assert.match(JSON.parse(init.body).messages[0].content[1].image_url.url, /^data:image\/jpeg;base64,/)
    calls++
    return Response.json({ choices: [{ message: { content: '[{"time":"00:01","text":"测试字幕"}]' } }] })
  })
  const request = {
    bvid: 'BV1nJ411V7bd', detectMode: 'fixed', mode: 'vlm', maxSheets: 1,
    outputDir: root, keepSheets: false, vlmBaseUrl: 'https://vision.invalid', vlmApiKey: 'fixture', vlmModel: 'mock',
  }
  assert.equal((await extractBilibiliHardsub(request)).plainText, '测试字幕')
  assert.equal((await extractBilibiliHardsub(request)).cached, true)
  assert.equal(calls, 1)
  for (const change of [{ maxSheets: 2 }, { stripsPerSheet: 4 }, { vlmBaseUrl: 'https://vision.invalid/v2' }]) {
    assert.equal((await extractBilibiliHardsub({ ...request, ...change })).cached, undefined)
  }
  assert.equal(calls, 4)
  assert.ok(existsSync(first.sheets[0].path))
})
