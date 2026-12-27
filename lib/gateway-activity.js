import { randomBytes } from 'node:crypto'
import { ignoreError } from './catch-log.js'
import { maskEmail } from './mask.js'
import { normalizeUsage, daysKey } from './local-gateway-protocol.js'
import { sanitizeSecrets } from './secret-scan.js'

const DEFAULT_ACTIVITY_LIMIT = 100

export function maskAccountRef(ref) {
  const value = String(ref || '').trim()
  if (!value) return null
  if (value.includes('@')) return maskEmail(value)
  if (value.length <= 4) return '***'
  return value.slice(0, 2) + '***' + value.slice(-2)
}

function sanitizeError(error) {
  if (!error) return null
  const code = String((error && error.code) || 'ERROR').slice(0, 100)
  const message = sanitizeSecrets(String((error && error.message) || error || '')).slice(0, 400)
  return { code, message }
}

function pathHistory(gateway, clientId, startedAt) {
  const history = gateway.deps && gateway.deps.history
  if (!history || typeof history.all !== 'function') return null
  try {
    const rows = history.all()
    if (!Array.isArray(rows)) return null
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]
      if (!row || String(row.clientId || '') !== String(clientId)) continue
      if (row.ts && startedAt && row.ts < startedAt - 1500) continue
      return row
    }
  } catch (err) { ignoreError('gateway-activity.js: history lookup failed', err) }
  return null
}

export class GatewayActivity {
  constructor({ now = () => Date.now(), limit = DEFAULT_ACTIVITY_LIMIT } = {}) {
    this.now = typeof now === 'function' ? now : () => Date.now()
    this.limit = Math.max(1, Number(limit) || DEFAULT_ACTIVITY_LIMIT)
    this.entries = []
    this.total = 0
  }
  begin({ endpoint, clientId, tokenName }) {
    return {
      id: 'act_' + randomBytes(6).toString('hex'),
      endpoint: String(endpoint || '').slice(0, 64),
      clientId: String(clientId || 'anonymous').slice(0, 120),
      tokenName: String(tokenName || '').slice(0, 80),
      startedAt: this.now(),
    }
  }
  record(handle, outcome = {}, gateway = null) {
    if (!handle) return null
    const row = gateway ? pathHistory(gateway, handle.clientId, handle.startedAt) : null
    const now = this.now()
    const usage = outcome.usage ? normalizeUsage(outcome.usage) : normalizeUsage(row ? {
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      cacheReadTokens: row.cacheReadTokens,
      reasoningTokens: row.reasoningTokens,
    } : {})
    const ttft = outcome.ttftMs != null ? outcome.ttftMs : (row && row.ttftMs != null ? row.ttftMs : null)
    const entry = {
      id: handle.id,
      ts: now,
      startedAt: handle.startedAt,
      durationMs: Math.max(0, now - handle.startedAt),
      clientId: handle.clientId,
      tokenName: handle.tokenName,
      endpoint: handle.endpoint,
      provider: String(outcome.provider || (row && row.provider) || '').slice(0, 80),
      model: String(outcome.model || (row && row.model) || '').slice(0, 160),
      account: maskAccountRef((row && row.ref) || outcome.account),
      status: Number(outcome.status) || (outcome.ok ? 200 : 500),
      ok: outcome.ok === true,
      ttftMs: typeof ttft === 'number' && ttft >= 0 ? Math.round(ttft) : null,
      inputTokens: usage.input,
      outputTokens: usage.output,
      totalTokens: usage.total,
      costUsd: Math.round((Number(outcome.costUsd) || 0) * 1000000) / 1000000,
      error: sanitizeError(outcome.error),
    }
    this.total += 1
    this.entries.unshift(entry)
    if (this.entries.length > this.limit) this.entries.length = this.limit
    return entry
  }
  list({ limit = 50, clientId = '', errorsOnly = false } = {}) {
    const max = Math.min(this.limit, Math.max(1, Number(limit) || 50))
    let rows = this.entries
    if (clientId) rows = rows.filter((row) => row.clientId === String(clientId))
    if (errorsOnly) rows = rows.filter((row) => !row.ok)
    return { entries: rows.slice(0, max), total: this.total }
  }
  clear() {
    this.entries = []
    this.total = 0
  }
}

function clientUsage(token, stats, now) {
  const rpmHits = (stats && Array.isArray(stats.rpmHits) ? stats.rpmHits : []).filter((ts) => now - ts < 60000)
  const tpmHits = (stats && Array.isArray(stats.tpmHits) ? stats.tpmHits : []).filter((row) => row && now - row.ts < 60000)
  const tpmUsed = tpmHits.reduce((sum, row) => sum + (Number(row.tokens) || 0), 0)
  const day = daysKey(now)
  const spent = token && token._spentDay === day ? Number(token._spentUsd) || 0 : 0
  return {
    id: token ? token.id : '',
    name: token ? token.name : '',
    preset: token ? token.preset : '',
    paused: Boolean(token && token.pausedAt),
    revoked: Boolean(token && token.revokedAt),
    requests: stats ? stats.requests : 0,
    errors: stats ? stats.errors : 0,
    inputTokens: stats ? stats.inputTokens : 0,
    outputTokens: stats ? stats.outputTokens : 0,
    totalTokens: stats ? stats.totalTokens : 0,
    costUsd: stats ? Number(stats.costUsd) || 0 : 0,
    rpmUsed: rpmHits.length,
    rpmLimit: token ? token.rpm || 0 : 0,
    tpmUsed,
    tpmLimit: token ? token.tpm || 0 : 0,
    dailyUsdSpent: Math.round(spent * 1000000) / 1000000,
    maxDailyUsd: token ? token.maxDailyUsd || 0 : 0,
    lastUsedAt: stats ? stats.lastUsedAt || 0 : 0,
  }
}

export function buildActivitySnapshot({ activity, tokens, tokenStats, options = {}, now = Date.now() }) {
  const current = typeof now === 'function' ? now() : now
  const listed = activity.list({
    limit: options.limit,
    clientId: options.clientId || '',
    errorsOnly: options.errorsOnly === true || options.errorsOnly === '1' || options.errorsOnly === 'true',
  })
  const clients = []
  const seen = new Set()
  for (const token of tokens.values()) {
    seen.add(token.id)
    clients.push(clientUsage(token, tokenStats.get(token.id), current))
  }
  for (const [clientId, stats] of tokenStats.entries()) {
    if (seen.has(clientId)) continue
    clients.push(clientUsage({ id: clientId, name: clientId === 'anonymous' ? 'anonymous' : '', preset: '' }, stats, current))
  }
  return {
    generatedAt: new Date(current).toISOString(),
    clients,
    entries: listed.entries,
    totalEntries: listed.total,
  }
}
