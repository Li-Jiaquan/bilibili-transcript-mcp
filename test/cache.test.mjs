import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { clearMemoryCache, readCache, writeCache } from '../src/cache.mjs'

test('cache writes and reads across memory and disk and respects TTL', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bili-cache-test-'))
  const prev = process.env.BILIBILI_CACHE_DIR
  process.env.BILIBILI_CACHE_DIR = dir
  try {
    clearMemoryCache()
    writeCache('test-ns', 'k1', { hello: 'world' }, 5_000)
    assert.deepEqual(readCache('test-ns', 'k1'), { hello: 'world' })

    // Clear memory to force disk read.
    clearMemoryCache()
    assert.deepEqual(readCache('test-ns', 'k1'), { hello: 'world' })

    // Expired entry returns null.
    writeCache('test-ns', 'expired', { a: 1 }, -10)
    clearMemoryCache()
    assert.equal(readCache('test-ns', 'expired'), null)
  } finally {
    if (prev === undefined) delete process.env.BILIBILI_CACHE_DIR
    else process.env.BILIBILI_CACHE_DIR = prev
    rmSync(dir, { recursive: true, force: true })
  }
})
