import assert from 'node:assert/strict'
import test from 'node:test'
import {
  extractBvid,
  extractSubtitleEntries,
  formatPaginatedReply,
  formatSrtTime,
  formatTimestamp,
  parseVideoInput,
  pickSubtitleTrack,
  renderSrt,
  wbiSign,
} from '../src/wbi.mjs'

test('extractBvid extracts valid BV IDs', () => {
  assert.equal(extractBvid('BV1nJ411V7bd'), 'BV1nJ411V7bd')
  assert.equal(extractBvid('https://www.bilibili.com/video/BV1jnCJzkEvD/?spm_id_from=333'), 'BV1jnCJzkEvD')
  assert.equal(extractBvid('not-a-bvid'), null)
})

test('parseVideoInput parses URL ?p= and explicit page override', async () => {
  const fromUrl = await parseVideoInput('https://www.bilibili.com/video/BV1nJ411V7bd/?p=103')
  assert.deepEqual(fromUrl, { bvid: 'BV1nJ411V7bd', page: 103 })

  const overridden = await parseVideoInput('https://www.bilibili.com/video/BV1nJ411V7bd/?p=103', 5)
  assert.deepEqual(overridden, { bvid: 'BV1nJ411V7bd', page: 5 })
})

test('wbiSign produces deterministic signed query and strips reserved chars', () => {
  const signed = wbiSign(
    { bvid: 'BV1nJ411V7bd', cid: '12345', note: "a!b'c(d)e*" },
    '7cd084941338484aae1ad9425b84077c',
    '4932caff0ff746eab6f01bf08b70ac45',
    1700000000,
  )
  assert.match(signed, /bvid=BV1nJ411V7bd/)
  assert.match(signed, /note=abcde/)
  assert.match(signed, /wts=1700000000&w_rid=[0-9a-f]{32}$/)
})

test('pickSubtitleTrack respects language priority', () => {
  const tracks = [
    { lan: 'en', subtitle_url: '//aisubtitle.hdslb.com/en.json' },
    { lan: 'ai-zh', subtitle_url: '//aisubtitle.hdslb.com/ai.json' },
    { lan: 'zh-CN', subtitle_url: '//aisubtitle.hdslb.com/zh.json' },
  ]
  assert.equal(pickSubtitleTrack(tracks, ['zh-cn', 'ai-zh', 'en'])?.lan, 'zh-CN')
})

test('extractSubtitleEntries, renderSrt, and formatPaginatedReply work cleanly', () => {
  const entries = extractSubtitleEntries({
    body: [
      { from: 0.5, to: 2.25, content: '第一句' },
      { from: 2.5, to: 4.0, content: '第二句' },
      { from: 5, to: 6, content: '   ' },
    ],
  })
  assert.equal(entries.length, 2)
  assert.equal(formatTimestamp(65), '01:05')
  assert.equal(formatTimestamp(3661), '01:01:01')
  assert.equal(formatSrtTime(2.25), '00:00:02,250')

  const srt = renderSrt(entries)
  assert.match(srt, /^1\n00:00:00,500 --> 00:00:02,250\n第一句/m)

  const page1 = formatPaginatedReply(
    { status: 'success', title: '测试', bvid: 'BV1nJ411V7bd', page: 1, totalPages: 1, language: 'zh', method: 'public-wbi', entries, plainText: '第一句\n第二句' },
    { offset: 0, maxChars: 3, format: 'text' },
  )
  assert.match(page1, /用 offset=3 继续/)
})
