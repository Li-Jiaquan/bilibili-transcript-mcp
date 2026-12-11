import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { getCacheDir } from './config.mjs'

const memoryStore = new Map()

function safeFilename(key) {
  return String(key).replace(/[^a-zA-Z0-9._-]/g, '_')
}

export function readCache(namespace, key) {
  const composite = `${namespace}:${key}`
  const now = Date.now()
  const mem = memoryStore.get(composite)
  if (mem && mem.expiresAt > now) return mem.value

  const file = path.join(getCacheDir(), namespace, `${safeFilename(key)}.json`)
  if (!existsSync(file)) return null
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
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
  const composite = `${namespace}:${key}`
  const record = { expiresAt: Date.now() + ttlMs, value }
  memoryStore.set(composite, record)
  try {
    const dir = path.join(getCacheDir(), namespace)
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, `${safeFilename(key)}.json`), JSON.stringify(record), 'utf8')
  } catch {
    // Disk cache is best-effort.
  }
}

export function clearMemoryCache() {
  memoryStore.clear()
}
