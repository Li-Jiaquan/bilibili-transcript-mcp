import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { getCacheDir } from './config.mjs'

const memoryStore = new Map()

export function cacheDigest(fields) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}

function safeFilename(key) {
  return String(key).replace(/[^a-zA-Z0-9._-]/g, '_')
}

export function readCache(namespace, key) {
  const composite = path.join(getCacheDir(), namespace, safeFilename(key) + '.json')
  const now = Date.now()
  const mem = memoryStore.get(composite)
  if (mem && mem.expiresAt > now) return mem.value

  if (mem) memoryStore.delete(composite)
  if (!existsSync(composite)) return null
  try {
    const raw = JSON.parse(readFileSync(composite, 'utf8'))
    if (raw && raw.expiresAt > now && raw.value !== undefined) {
      memoryStore.set(composite, raw)
      return raw.value
    }
  } catch {
    // Ignore corrupted cache file.
  }
  return null
}

export function writeCache(namespace, key, value, ttlMs = 5 * 60 * 1000) {
  const composite = path.join(getCacheDir(), namespace, safeFilename(key) + '.json')
  const record = { expiresAt: Date.now() + ttlMs, value }
  memoryStore.set(composite, record)
  const temp = composite + '.' + randomUUID() + '.tmp'
  try {
    mkdirSync(path.dirname(composite), { recursive: true, mode: 0o700 })
    writeFileSync(temp, JSON.stringify(record), { flag: 'wx', mode: 0o600 })
    renameSync(temp, composite)
  } catch {
    // Keep the in-memory result if disk caching fails.
    try {
      unlinkSync(temp)
    } catch {
      // The temporary file may never have been created.
    }
  }
}

export function clearMemoryCache() {
  memoryStore.clear()
}
