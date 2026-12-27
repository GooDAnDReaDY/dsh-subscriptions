import { createHash, randomBytes } from 'node:crypto'
import { ignoreError } from './catch-log.js'
import { sanitizeSecrets } from './secret-scan.js'

export const GATEWAY_DEFAULTS = Object.freeze({
  enabled: false,
  host: '127.0.0.1',
  port: 3091,
  requireAuth: true,
  defaultPreset: 'balanced',
  maxConcurrentRequests: 8,
  allowNonLoopback: false,
})

export function clampInt(value, fallback, min, max) {
  const n = Math.floor(Number(value))
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

export function daysKey(now) {
  return new Date(now).toISOString().slice(0, 10)
}

export function normalizeLocalGatewayConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  return {
    enabled: src.enabled === true,
    host: String(src.host || GATEWAY_DEFAULTS.host).trim() || GATEWAY_DEFAULTS.host,
    port: clampInt(src.port, GATEWAY_DEFAULTS.port, 1, 65535),
    requireAuth: src.requireAuth !== false,
    defaultPreset: String(src.defaultPreset || GATEWAY_DEFAULTS.defaultPreset).trim() || GATEWAY_DEFAULTS.defaultPreset,
    maxConcurrentRequests: clampInt(src.maxConcurrentRequests, GATEWAY_DEFAULTS.maxConcurrentRequests, 1, 128),
    allowNonLoopback: src.allowNonLoopback === true,
    tokens: Array.isArray(src.tokens) ? src.tokens.filter((row) => row && typeof row === 'object' && !Array.isArray(row)) : [],
  }
}

export function gatewayTokenHash(secret) {
  return createHash('sha256').update(String(secret || '')).digest('hex')
}

export function publicToken(row) {
  return {
    id: row.id,
    name: row.name || '',
    preset: row.preset || '',
    maxDailyUsd: row.maxDailyUsd || 0,
    allowedModels: Array.isArray(row.allowedModels) ? row.allowedModels.slice() : [],
    rpm: row.rpm || 0,
    tpm: row.tpm || 0,
    createdAt: row.createdAt || 0,
    revokedAt: row.revokedAt || null,
    paused: Boolean(row.pausedAt),
    pausedAt: row.pausedAt || null,
    masked: String(row.id || '') + ':***',
  }
}

export function normalizeTokenInput(input, now) {
  const src = input && typeof input === 'object' ? input : {}
  const name = String(src.name || '').trim().slice(0, 80)
  if (!name) return { ok: false, error: 'name is required' }
  const allowedModels = Array.isArray(src.allowedModels)
    ? [...new Set(src.allowedModels.map((v) => String(v || '').trim()).filter(Boolean))].slice(0, 200)
    : []
  const maxDailyUsd = Number(src.maxDailyUsd)
  if (src.maxDailyUsd != null && (!Number.isFinite(maxDailyUsd) || maxDailyUsd < 0)) return { ok: false, error: 'maxDailyUsd must be a non-negative number' }
  const rpm = src.rpm != null ? clampInt(src.rpm, 0, 0, 100000) : 0
  const tpm = src.tpm != null ? clampInt(src.tpm, 0, 0, 100000000) : 0
  return {
    ok: true,
    value: {
      name,
      preset: String(src.preset || '').trim().slice(0, 80),
      provider: String(src.provider || '').trim().slice(0, 80),
      model: String(src.model || '').trim().slice(0, 160),
      maxDailyUsd: src.maxDailyUsd != null ? Math.round(maxDailyUsd * 10000) / 10000 : 0,
      allowedModels,
      rpm,
      tpm,
      createdAt: now,
      revokedAt: null,
    },
  }
}

export function normalizeUsage(usage) {
  const u = usage && typeof usage === 'object' ? usage : {}
  const input = Number(u.inputTokens ?? u.prompt_tokens ?? u.input ?? u.input_tokens ?? u.promptTokens ?? 0) || 0
  const output = Number(u.outputTokens ?? u.completion_tokens ?? u.output ?? u.output_tokens ?? u.completionTokens ?? 0) || 0
  const cacheRead = Number(u.cacheReadTokens ?? u.cache_read_input_tokens ?? u.cacheRead ?? 0) || 0
  const cacheWrite = Number(u.cacheWriteTokens ?? u.cache_creation_input_tokens ?? u.cacheWrite ?? 0) || 0
  const reasoning = Number(u.reasoningTokens ?? u.reasoning_tokens ?? u.reasoning ?? 0) || 0
  return { input, output, total: input + output, cacheRead, cacheWrite, reasoning }
}

export function completionId(prefix) {
  return prefix + randomBytes(12).toString('hex')
}

export function mapOpenAiFinish(kind) {
  if (kind === 'tool-calls' || kind === 'tool_calls') return 'tool_calls'
  if (kind === 'max-tokens' || kind === 'max_tokens') return 'length'
  if (kind === 'error') return 'error'
  return 'stop'
}

export function mapAnthropicStop(kind, sawTool) {
  if (kind === 'tool-calls' || kind === 'tool_calls' || sawTool) return 'tool_use'
  if (kind === 'max-tokens' || kind === 'max_tokens') return 'max_tokens'
  return 'end_turn'
}

export function flattenSystem(value) {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  return value
    .map((block) => (typeof block === 'string' ? block : (block && typeof block.text === 'string' ? block.text : '')))
    .join('\n')
}

export function normalizeOpenAiMessages(messages) {
  if (!Array.isArray(messages)) return null
  return messages
    .filter((m) => m && typeof m === 'object')
    .map((m) => {
      const out = { role: String(m.role || 'user'), content: m.content }
      if (m.tool_calls) out.tool_calls = m.tool_calls
      if (m.tool_call_id) out.tool_call_id = m.tool_call_id
      if (m.name) out.name = m.name
      return out
    })
}

export function normalizeAnthropicMessages(messages) {
  if (!Array.isArray(messages)) return null
  const out = []
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    const role = String(message.role || 'user')
    if (typeof message.content === 'string') {
      out.push({ role, content: message.content })
      continue
    }
    if (!Array.isArray(message.content)) {
      out.push({ role, content: '' })
      continue
    }
    if (role === 'assistant') {
      const blocks = []
      for (const block of message.content) {
        if (!block || typeof block !== 'object') continue
        if (block.type === 'text' && typeof block.text === 'string') {
          blocks.push({ type: 'text', text: block.text })
        } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
          blocks.push({ type: 'reasoning', text: block.thinking })
        } else if (block.type === 'tool_use') {
          blocks.push({
            type: 'tool-call',
            id: String(block.id || ''),
            name: String(block.name || ''),
            arguments: typeof block.input === 'string' ? block.input : JSON.stringify(block.input || {}),
          })
        }
      }
      out.push({ role, content: blocks })
      continue
    }
    const blocks = []
    for (const block of message.content) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'text' && typeof block.text === 'string') {
        blocks.push({ type: 'text', text: block.text })
      } else if (block.type === 'tool_result') {
        const content = typeof block.content === 'string'
          ? block.content
          : (Array.isArray(block.content) ? flattenSystem(block.content) : JSON.stringify(block.content || ''))
        blocks.push({
          type: 'tool-result',
          tool_use_id: String(block.tool_use_id || block.id || ''),
          content,
        })
      } else if (block.type === 'image' && block.source) {
        blocks.push(block)
      }
    }
    out.push({ role, content: blocks })
  }
  return out
}

export function writeJsonResponse(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded) return
  try {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...extraHeaders,
    })
    res.end(JSON.stringify(payload))
  } catch (err) { ignoreError('local-gateway.js: response closed', err) }
}

export function writeSse(res, event, payload) {
  if (res.writableEnded || res.destroyed) return false
  const body = (event ? 'event: ' + event + '\n' : '') + 'data: ' + (typeof payload === 'string' ? payload : JSON.stringify(payload)) + '\n\n'
  try {
    res.write(body)
    return true
  } catch (err) {
    ignoreError('local-gateway.js: sse write failed', err)
    return false
  }
}

export function gatewayError(status, code, message) {
  const err = /** @type {Error & { status?: number, code?: string }} */ (new Error(String(message || code)))
  err.status = status
  err.code = code
  return err
}

export function sanitizeGatewayError(err) {
  const status = Number(err && err.status) || 502
  const code = String((err && err.code) || 'UPSTREAM_ERROR').slice(0, 100)
  const message = sanitizeSecrets(String((err && err.message) || err || 'upstream error')).slice(0, 400)
  return { status, code, message }
}
