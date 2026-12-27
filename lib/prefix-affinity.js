import { createHash } from 'node:crypto'

/**
 * #1259: prefix-aware sticky routing.
 *
 * Only a truncated SHA-256 of the immutable request prefix leaves this module;
 * raw system prompts, tool schemas and messages are never stored. The map is a
 * bounded LRU of recently warmed accounts, keyed by that hash.
 */

export const PREFIX_AFFINITY_DEFAULTS = Object.freeze({
  enabled: true,
  minPrefixTokens: 1024,
  maxEntries: 500,
  ttlByVendorMs: { claude: 300000, codex: 300000, antigravity: 300000 },
  allowBreakOnQueueDepth: 3,
})

const entries = new Map()
const stats = {
  lookups: 0,
  hits: 0,
  misses: 0,
  writes: 0,
  evictions: 0,
  ttlExpired: 0,
  brokenOnQueue: 0,
}

function numberOr(value, fallback, min = 0) {
  const n = Number(value)
  return Number.isFinite(n) && n >= min ? n : fallback
}

export function normalizePrefixAffinityConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const ttl = src.ttlByVendorMs && typeof src.ttlByVendorMs === 'object' ? src.ttlByVendorMs : {}
  return {
    enabled: src.enabled !== false,
    minPrefixTokens: Math.floor(numberOr(src.minPrefixTokens, PREFIX_AFFINITY_DEFAULTS.minPrefixTokens, 0)),
    maxEntries: Math.floor(numberOr(src.maxEntries, PREFIX_AFFINITY_DEFAULTS.maxEntries, 1)),
    allowBreakOnQueueDepth: Math.floor(numberOr(src.allowBreakOnQueueDepth, PREFIX_AFFINITY_DEFAULTS.allowBreakOnQueueDepth, 0)),
    ttlByVendorMs: Object.fromEntries(Object.entries(ttl).map(([vendor, value]) => [String(vendor), Math.floor(numberOr(value, 300000, 1))])),
  }
}

function canonicalValue(value, depth = 0) {
  if (depth > 8 || value == null) return ''
  if (typeof value === 'string') return value.replace(/\s+/g, ' ').trim()
  if (typeof value !== 'object') return String(value)
  if (Array.isArray(value)) return '[' + value.map((item) => canonicalValue(item, depth + 1)).join(',') + ']'
  const keys = Object.keys(value).sort()
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalValue(value[key], depth + 1)).join(',') + '}'
}

function textOfBlock(block) {
  if (!block || typeof block !== 'object') return ''
  if (block.type === 'text' || block.type === 'input_text') return String(block.text || '')
  if (block.type === 'tool-call' || block.type === 'tool_use') return canonicalValue({ name: block.name, args: block.arguments ?? block.input })
  if (block.type === 'image') return '[image]'
  return ''
}

function messageText(message) {
  if (!message || typeof message !== 'object') return ''
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(textOfBlock).join('')
}

function toolSpecs(tools) {
  if (!Array.isArray(tools)) return []
  return tools.map((tool) => tool && typeof tool === 'object'
    ? { name: tool.name || tool.function?.name || '', description: tool.description || tool.function?.description || '', schema: tool.parameters || tool.inputSchema || tool.function?.parameters || {} }
    : { name: String(tool || '') }).sort((a, b) => String(a.name).localeCompare(String(b.name)))
}

/**
 * Canonical request prefix hash; returns null for short/unstable prompts.
 * @param {{ model?: string, system?: any, messages?: any[], tools?: any[], options?: any }} input
 */
export function computePrefixHash({ model, system = '', messages = [], tools = [], options = {} } = {}) {
  const cfg = normalizePrefixAffinityConfig(options)
  if (!cfg.enabled) return null
  const list = Array.isArray(messages) ? messages : []
  const systemParts = []
  if (system) systemParts.push(typeof system === 'string' ? system : canonicalValue(system))
  for (const message of list) {
    if (message && (message.role === 'system' || message.role === 'developer')) systemParts.push(messageText(message))
  }
  const prefixMessages = list
    .filter((message) => message && message.role !== 'system' && message.role !== 'developer')
    .slice(0, 2)
    .map((message) => ({ role: message.role, text: messageText(message).slice(0, 4096) }))
  const canonical = JSON.stringify({
    family: String(model || '').toLowerCase().replace(/[-_.](latest|preview|beta)$/i, ''),
    system: systemParts.join('\n').replace(/\s+/g, ' ').trim(),
    tools: toolSpecs(tools),
    prefix: prefixMessages,
  })
  const estimatedTokens = Math.ceil(canonical.length / 4)
  if (estimatedTokens < cfg.minPrefixTokens) return null
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16)
}

/** Look up an unexpired affinity entry without updating it. */
export function getPrefixAffinity(hash, nowMs = Date.now()) {
  if (!hash) return null
  stats.lookups += 1
  const entry = entries.get(String(hash))
  if (!entry) {
    stats.misses += 1
    return null
  }
  if (Number(nowMs) - entry.lastUsedAt > entry.ttlMs) {
    entries.delete(String(hash))
    stats.ttlExpired += 1
    stats.misses += 1
    return null
  }
  stats.hits += 1
  entries.delete(String(hash))
  entries.set(String(hash), entry)
  return { ...entry }
}

/**
 * Record or refresh the warm account for a prefix.
 * @param {string} hash
 * @param {{ accountRef?: string, vendor?: string, nowMs?: number, ttlMs?: number, options?: any }} input
 */
export function recordPrefixAffinity(hash, { accountRef, vendor, nowMs = Date.now(), ttlMs, options = {} } = {}) {
  if (!hash || !accountRef) return null
  const cfg = normalizePrefixAffinityConfig(options)
  if (!cfg.enabled) return null
  const vendorName = String(vendor || '')
  const ttl = numberOr(ttlMs, numberOr(cfg.ttlByVendorMs[vendorName], 300000, 1), 1)
  const key = String(hash)
  const existing = entries.get(key)
  const entry = {
    accountRef: String(accountRef),
    vendor: vendorName,
    lastUsedAt: Number(nowMs) || Date.now(),
    hits: (existing && existing.accountRef === String(accountRef) ? existing.hits : 0) + 1,
    ttlMs: ttl,
  }
  entries.delete(key)
  entries.set(key, entry)
  while (entries.size > cfg.maxEntries) {
    const oldest = entries.keys().next().value
    entries.delete(oldest)
    stats.evictions += 1
  }
  stats.writes += 1
  return { ...entry }
}

export function invalidatePrefixAffinity(accountRef) {
  const ref = String(accountRef || '')
  if (!ref) return 0
  let removed = 0
  for (const [hash, entry] of entries.entries()) {
    if (entry.accountRef === ref) {
      entries.delete(hash)
      removed += 1
    }
  }
  return removed
}

export function resolvePrefixAffinity(hash, accounts, options = {}) {
  if (!hash || !Array.isArray(accounts)) return null
  const entry = getPrefixAffinity(hash, options.nowMs)
  if (!entry) return null
  const account = accounts.find((candidate) => candidate && (candidate.ref || candidate.id) === entry.accountRef)
  if (!account) {
    invalidatePrefixAffinity(entry.accountRef)
    return null
  }
  const queueDepth = Number(account.queuedStreams ?? account.queueDepth ?? 0) || 0
  const cfg = normalizePrefixAffinityConfig(options)
  if (cfg.allowBreakOnQueueDepth > 0 && queueDepth > cfg.allowBreakOnQueueDepth) {
    stats.brokenOnQueue += 1
    return null
  }
  return { ...entry, account }
}

export function getPrefixAffinityStats() {
  return { entries: entries.size, ...stats }
}

export function resetPrefixAffinityState() {
  entries.clear()
  for (const key of Object.keys(stats)) stats[key] = 0
}
