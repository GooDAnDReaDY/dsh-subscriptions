import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ignoreError } from './catch-log.js'
import { decryptWithPassphrase, encryptWithPassphrase } from './crypto.js'
import { isSecretLike } from './secret-scan.js'

/**
 * #1265: opt-in deterministic response cache.
 *
 * Only exact, temperature<=maxTemperature requests are eligible. The disk
 * entry contains the response chunks and a hash key, never the request text.
 * Encryption at rest uses the existing passphrase helper when a master key is
 * available; every disk failure degrades to a normal upstream request.
 */

export const RESPONSE_CACHE_DEFAULTS = Object.freeze({
  enabled: false,
  maxTemperature: 0,
  ttlMs: 3600000,
  maxEntries: 500,
  maxSizeMb: 50,
  encryptAtRest: true,
  allowStreamingReplay: true,
})

const VERSION = 1

function numberOr(value, fallback, min = 0) {
  const n = Number(value)
  return Number.isFinite(n) && n >= min ? n : fallback
}

export function normalizeResponseCacheConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  return {
    enabled: src.enabled === true,
    maxTemperature: numberOr(src.maxTemperature, RESPONSE_CACHE_DEFAULTS.maxTemperature, 0),
    ttlMs: Math.floor(numberOr(src.ttlMs, RESPONSE_CACHE_DEFAULTS.ttlMs, 1)),
    maxEntries: Math.floor(numberOr(src.maxEntries, RESPONSE_CACHE_DEFAULTS.maxEntries, 1)),
    maxSizeMb: numberOr(src.maxSizeMb, RESPONSE_CACHE_DEFAULTS.maxSizeMb, 0.1),
    encryptAtRest: src.encryptAtRest !== false,
    allowStreamingReplay: src.allowStreamingReplay !== false,
  }
}

export function isCacheBypassed(options = {}) {
  if (!options || typeof options !== 'object') return false
  if (options.cacheBypass === true || options.noCache === true || options.noCache === 'no-cache') return true
  if (options.metadata && (options.metadata.cacheBypass === true || options.metadata.noCache === true)) return true
  const headers = options.headers && typeof options.headers === 'object' ? options.headers : {}
  const requestHeaders = options.requestHeaders && typeof options.requestHeaders === 'object' ? options.requestHeaders : {}
  const merged = { ...requestHeaders, ...headers }
  const value = merged['x-dsh-cache'] || merged['X-DSH-Cache'] || merged['cache-control'] || merged['Cache-Control']
  return /bypass|no-cache/i.test(String(value || ''))
}

export function isCacheableRequest(options = {}, config = {}) {
  const cfg = normalizeResponseCacheConfig(config)
  if (!cfg.enabled) return false
  if (isCacheBypassed(options)) return false
  if (typeof options.temperature !== 'number' || !Number.isFinite(options.temperature)) return false
  if (options.temperature > cfg.maxTemperature) return false
  if (options.stream !== false && cfg.allowStreamingReplay === false) return false
  return true
}

function canonical(value, depth = 0) {
  if (depth > 12 || value == null) return ''
  if (typeof value === 'string') return value
  if (typeof value !== 'object') return String(value)
  if (Array.isArray(value)) return '[' + value.map((item) => canonical(item, depth + 1)).join(',') + ']'
  const keys = Object.keys(value).sort()
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonical(value[key], depth + 1)).join(',') + '}'
}

export function buildResponseCacheKey(options = {}) {
  const payload = canonical({
    provider: options.provider,
    model: options.model,
    system: options.system ?? options.systemPrompt ?? '',
    messages: options.messages,
    tools: options.tools,
    tool_choice: options.tool_choice,
    response_format: options.response_format,
    reasoning_effort: options.reasoning_effort || options.reasoningEffort,
    thinking_budget: options.thinkingBudget,
    service_tier: options.service_tier,
    temperature: options.temperature,
    max_tokens: options.max_tokens ?? options.maxTokens,
  })
  return createHash('sha256').update(payload).digest('hex').slice(0, 32)
}

export function responseCacheDir() {
  const base = process.env.DSH_HOME && String(process.env.DSH_HOME).trim()
    ? String(process.env.DSH_HOME).trim()
    : join(homedir(), '.dsh')
  return join(base, 'subscriptions', 'response-cache')
}

function safeCacheKey(key) {
  const text = String(key || '')
  return /^[A-Za-z0-9_-]{1,128}$/.test(text) ? text : ''
}

function safeEntryPath(dir, file) {
  const name = String(file || '')
  if (!name || name.includes('..') || !/^[A-Za-z0-9._-]+\.json$/.test(name)) return null
  return join(dir, name)
}

export class ResponseCache {
  constructor({ dir = responseCacheDir() } = {}) {
    this.dir = dir
    this.indexFile = join(dir, 'index.json')
    this.configure({}, '')
    this.index = null
    this.stats = {
      hits: 0,
      misses: 0,
      writes: 0,
      evictions: 0,
      expired: 0,
      errors: 0,
      skippedNoKey: 0,
      bytes: 0,
      savedTokens: 0,
    }
  }

  configure(config = {}, masterKey = '') {
    this.config = normalizeResponseCacheConfig({ ...this.config, ...config })
    this.masterKey = String(masterKey || '')
    return this.config
  }

  async ensureIndex() {
    if (this.index) return this.index
    try {
      const parsed = JSON.parse(await readFile(this.indexFile, 'utf8'))
      this.index = parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object' ? parsed : { version: VERSION, entries: {} }
    } catch (err) {
      ignoreError('response-cache.js: missing or corrupt index, starting empty', err)
      this.index = { version: VERSION, entries: {} }
    }
    return this.index
  }

  async saveIndex() {
    try {
      await mkdir(this.dir, { recursive: true, mode: 0o700 })
      const body = JSON.stringify(this.index || { version: VERSION, entries: {} })
      await writeFile(this.indexFile, body, { encoding: 'utf8', mode: 0o600 })
    } catch (err) {
      this.stats.errors += 1
      ignoreError('response-cache.js: index write failed', err)
    }
  }

  async get(key) {
    if (!this.config.enabled) return null
    const keyText = safeCacheKey(key)
    if (!keyText) return null
    const index = await this.ensureIndex()
    const meta = index.entries[keyText]
    if (!meta) {
      this.stats.misses += 1
      return null
    }
    const filePath = safeEntryPath(this.dir, meta.file)
    if (!filePath) {
      delete index.entries[keyText]
      this.stats.errors += 1
      await this.saveIndex()
      return null
    }
    if (Number(meta.expiresAt) <= Date.now()) {
      delete index.entries[keyText]
      await rm(filePath, { force: true }).catch((err) => ignoreError('response-cache.js: expired file cleanup', err))
      this.stats.expired += 1
      this.stats.misses += 1
      await this.saveIndex()
      return null
    }
    try {
      let raw = await readFile(filePath, 'utf8')
      if (raw.startsWith('DSHE')) {
        if (!this.masterKey) throw new Error('response cache is encrypted at rest but no master key is configured')
        raw = decryptWithPassphrase(raw, this.masterKey)
      }
      const entry = JSON.parse(raw)
      if (!entry || entry.version !== VERSION || !Array.isArray(entry.chunks)) throw new Error('invalid response cache entry')
      meta.lastUsedAt = Date.now()
      meta.hits = Number(meta.hits || 0) + 1
      this.stats.hits += 1
      this.stats.savedTokens += Number(entry.savedTokens) || 0
      await this.saveIndex()
      return entry
    } catch (err) {
      this.stats.errors += 1
      this.stats.misses += 1
      delete index.entries[keyText]
      await rm(filePath, { force: true }).catch((rmErr) => ignoreError('response-cache.js: corrupt file cleanup', rmErr))
      await this.saveIndex()
      ignoreError('response-cache.js: cache read failed, falling back upstream', err)
      return null
    }
  }

  async set(key, chunks, { tokens = 0, requestText = '', responseText = '' } = {}) {
    if (!this.config.enabled || !Array.isArray(chunks) || !chunks.length) return false
    const keyText = safeCacheKey(key)
    if (!keyText) return false
    const responseBlob = responseText || JSON.stringify(chunks)
    if (isSecretLike(requestText) || isSecretLike(responseBlob)) {
      ignoreError('response-cache.js: request or response looks like it contains a secret; not caching', new Error('secret-like content'))
      return false
    }
    // Never write plaintext when the operator asked for encryption at rest.
    if (this.config.encryptAtRest && !this.masterKey) {
      this.stats.skippedNoKey += 1
      ignoreError('response-cache.js: encryptAtRest is enabled but no master key is configured; not caching', new Error('missing master key'))
      return false
    }
    try {
      const index = await this.ensureIndex()
      await mkdir(this.dir, { recursive: true, mode: 0o700 })
      const entry = {
        version: VERSION,
        createdAt: Date.now(),
        expiresAt: Date.now() + this.config.ttlMs,
        chunks,
        savedTokens: Math.max(0, Number(tokens) || 0),
      }
      let body = JSON.stringify(entry)
      if (this.config.encryptAtRest) body = encryptWithPassphrase(body, this.masterKey)
      const file = keyText + '.json'
      await writeFile(join(this.dir, file), body, { encoding: 'utf8', mode: 0o600 })
      index.entries[keyText] = {
        file,
        createdAt: entry.createdAt,
        lastUsedAt: entry.createdAt,
        expiresAt: entry.expiresAt,
        size: Buffer.byteLength(body),
        tokens: entry.savedTokens,
        hits: 0,
      }
      this.stats.writes += 1
      await this.evict()
      await this.saveIndex()
      return true
    } catch (err) {
      this.stats.errors += 1
      ignoreError('response-cache.js: cache write failed, request continues uncached', err)
      return false
    }
  }

  async evict() {
    const index = await this.ensureIndex()
    const entries = Object.entries(index.entries)
      .sort((a, b) => Number(a[1].lastUsedAt) - Number(b[1].lastUsedAt))
    let total = entries.reduce((sum, [, meta]) => sum + (Number(meta.size) || 0), 0)
    const maxBytes = Math.floor(this.config.maxSizeMb * 1024 * 1024)
    while (entries.length && (entries.length > this.config.maxEntries || total > maxBytes)) {
      const [key, meta] = entries.shift()
      delete index.entries[key]
      const filePath = meta ? safeEntryPath(this.dir, meta.file) : null
      if (filePath) await rm(filePath, { force: true }).catch((err) => ignoreError('response-cache.js: eviction cleanup', err))
      total -= Number(meta && meta.size) || 0
      this.stats.evictions += 1
    }
    this.stats.bytes = total
  }

  async clear() {
    const index = await this.ensureIndex()
    const removed = Object.keys(index.entries).length
    for (const meta of Object.values(index.entries)) {
      const filePath = meta ? safeEntryPath(this.dir, meta.file) : null
      if (filePath) await rm(filePath, { force: true }).catch((err) => ignoreError('response-cache.js: clear cleanup', err))
    }
    index.entries = {}
    this.stats.bytes = 0
    await this.saveIndex()
    return removed
  }

  getStats() {
    return {
      ...this.stats,
      enabled: this.config.enabled === true,
      encryptedAtRest: this.config.encryptAtRest === true && Boolean(this.masterKey),
      entries: this.index ? Object.keys(this.index.entries).length : 0,
    }
  }
}

export const defaultResponseCache = new ResponseCache()
