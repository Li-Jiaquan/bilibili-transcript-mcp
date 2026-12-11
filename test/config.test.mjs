import assert from 'node:assert/strict'
import test from 'node:test'
import { parseArgs } from '../bin/cli.mjs'
import { getEnvCookieInfo, getVlmConfig, isSubtitleResponseUrl, normalizeSubtitleUrl, sanitizeBilibiliUrl } from '../src/config.mjs'

test('sanitizeBilibiliUrl allows only Bilibili domains', () => {
  assert.equal(sanitizeBilibiliUrl(''), 'https://www.bilibili.com/')
  assert.equal(sanitizeBilibiliUrl('https://www.bilibili.com/video/BV1nJ411V7bd/'), 'https://www.bilibili.com/video/BV1nJ411V7bd/')
  assert.equal(sanitizeBilibiliUrl('https://b23.tv/abc123'), 'https://b23.tv/abc123')
  assert.throws(() => sanitizeBilibiliUrl('https://evil.example.com/'), /仅允许打开 B 站域名/)
  assert.throws(() => sanitizeBilibiliUrl('http://127.0.0.1:8080/'), /仅允许打开 B 站域名/)
  assert.throws(() => sanitizeBilibiliUrl('file:///etc/passwd'), /仅允许 http\/https/)
})

test('isSubtitleResponseUrl and normalizeSubtitleUrl validate CDN hosts', () => {
  assert.equal(normalizeSubtitleUrl('//aisubtitle.hdslb.com/bfs/ai_subtitle/test.json'), 'https://aisubtitle.hdslb.com/bfs/ai_subtitle/test.json')
  assert.equal(normalizeSubtitleUrl('http://aisubtitle.hdslb.com/bfs/subtitle/test.json'), 'https://aisubtitle.hdslb.com/bfs/subtitle/test.json')
  assert.equal(isSubtitleResponseUrl('https://aisubtitle.hdslb.com/bfs/ai_subtitle/prod/123'), true)
  assert.equal(isSubtitleResponseUrl('https://evil.com/bfs/ai_subtitle/prod/123'), false)
})

test('getEnvCookieInfo and getVlmConfig read overrides and env cleanly', () => {
  const prev = process.env.BILIBILI_SESSDATA
  process.env.BILIBILI_SESSDATA = 'abc123'
  try {
    const info = getEnvCookieInfo()
    assert.equal(info.source, 'env')
    assert.equal(info.hasSessData, true)
    assert.equal(info.header, 'SESSDATA=abc123')
  } finally {
    if (prev === undefined) delete process.env.BILIBILI_SESSDATA
    else process.env.BILIBILI_SESSDATA = prev
  }

  const vlm = getVlmConfig({ apiKey: 'test-key', baseUrl: 'https://api.example.com/v1/', model: 'test-vlm' })
  assert.equal(vlm.configured, true)
  assert.equal(vlm.baseUrl, 'https://api.example.com/v1')
  assert.equal(vlm.model, 'test-vlm')
})

test('CLI parseArgs rejects missing flag values and invalid numbers', () => {
  assert.throws(() => parseArgs(['BV1nJ411V7bd', '--page']), /缺少取值/)
  assert.throws(() => parseArgs(['BV1nJ411V7bd', '--page', 'abc']), /需要有效整数/)
  assert.throws(() => parseArgs(['BV1nJ411V7bd', '--start', '-5']), /超出允许范围/)
  const ok = parseArgs(['BV1nJ411V7bd', '--hardsub', '--start', '300', '--end', '330', '--detect', 'change'])
  assert.equal(ok.hardsub, true)
  assert.equal(ok.startSec, 300)
  assert.equal(ok.endSec, 330)
  assert.equal(ok.detectMode, 'change')
})
