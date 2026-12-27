import { randomBytes } from 'node:crypto'
import { ignoreError } from './catch-log.js'
import { validateOutboundUrl } from './webhook-url.js'

/**
 * #1270: zero-dependency OTLP/HTTP JSON trace exporter.
 *
 * Spans carry routing/observability metadata only (vendor, model, status,
 * timings, fallback index, cache hit). Prompt text, responses, credentials,
 * emails and request ids are never recorded. Batches are bounded to 200 spans
 * and a failing collector never blocks or retries an LLM request.
 */

export const OTEL_DEFAULTS = Object.freeze({
  enabled: false,
  endpoint: 'http://127.0.0.1:4318/v1/traces',
  serviceName: 'dsh-subscriptions',
  sampleRate: 1,
  batchSize: 50,
  flushIntervalMs: 5000,
  headersEnv: '',
  timeoutMs: 5000,
})

const MAX_BUFFER = 200
const ERROR_LOG_COOLDOWN_MS = 5 * 60 * 1000
const SENSITIVE_ATTR_RE = /prompt|content|message|token|email|authorization|secret|cookie|password|credential/i

function numberOr(value, fallback, min, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

export function normalizeObservabilityConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const prometheus = src.prometheus && typeof src.prometheus === 'object' ? src.prometheus : {}
  const otlp = src.otlp && typeof src.otlp === 'object' ? src.otlp : {}
  return {
    prometheus: {
      includeAccountLabels: prometheus.includeAccountLabels === true,
    },
    otlp: {
      enabled: otlp.enabled === true,
      endpoint: String(otlp.endpoint || OTEL_DEFAULTS.endpoint).trim(),
      serviceName: String(otlp.serviceName || OTEL_DEFAULTS.serviceName).trim() || OTEL_DEFAULTS.serviceName,
      sampleRate: numberOr(otlp.sampleRate, OTEL_DEFAULTS.sampleRate, 0, 1),
      batchSize: Math.floor(numberOr(otlp.batchSize, OTEL_DEFAULTS.batchSize, 1, MAX_BUFFER)),
      flushIntervalMs: Math.floor(numberOr(otlp.flushIntervalMs, OTEL_DEFAULTS.flushIntervalMs, 1000, 600000)),
      headersEnv: String(otlp.headersEnv || '').trim(),
      timeoutMs: Math.floor(numberOr(otlp.timeoutMs, OTEL_DEFAULTS.timeoutMs, 500, 60000)),
    },
  }
}

function attrValue(value) {
  if (typeof value === 'boolean') return { boolValue: value }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value }
  }
  if (value == null) return null
  return { stringValue: String(value).slice(0, 200) }
}

function attributesOf(input) {
  const out = []
  if (!input || typeof input !== 'object') return out
  for (const [key, value] of Object.entries(input)) {
    if (!key || SENSITIVE_ATTR_RE.test(key)) continue
    const encoded = attrValue(value)
    if (encoded) out.push({ key: String(key).slice(0, 80), value: encoded })
  }
  return out.sort((a, b) => a.key.localeCompare(b.key))
}

function headersFromEnv(envName, env = process.env) {
  const name = String(envName || '').trim()
  if (!name || !env || typeof env[name] !== 'string' || !env[name].trim()) return {}
  try {
    const parsed = JSON.parse(env[name])
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (!/^[A-Za-z0-9-]+$/.test(key) || typeof value !== 'string') continue
      if (/authorization|cookie/i.test(key)) out[key] = value
      else out[key] = value.slice(0, 200)
    }
    return out
  } catch (err) {
    ignoreError('otel-exporter.js: headersEnv is not valid JSON', err)
    return {}
  }
}

export class OtelExporter {
  constructor(options = {}) {
    this.config = normalizeObservabilityConfig(options.config || options).otlp
    this.env = options.env || process.env
    this.fetchImpl = options.fetchImpl || fetch
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.random = typeof options.random === 'function' ? options.random : Math.random
    this.buffer = []
    this.timer = null
    this.stats = { sampled: 0, skipped: 0, queued: 0, sent: 0, failed: 0, dropped: 0, batches: 0 }
    this.lastErrorAt = 0
  }

  configure(config = {}) {
    const cfg = config && config.otlp ? normalizeObservabilityConfig(config) : normalizeObservabilityConfig({ otlp: config })
    this.config = cfg.otlp
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (this.config.enabled) {
      this.timer = setInterval(() => { this.flush().catch(ignoreErr('otel-exporter.js: scheduled flush')) }, this.config.flushIntervalMs)
      if (typeof this.timer.unref === 'function') this.timer.unref()
    }
    return this.config
  }

  dispose() {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  reset() {
    this.buffer = []
    this.stats = { sampled: 0, skipped: 0, queued: 0, sent: 0, failed: 0, dropped: 0, batches: 0 }
    this.lastErrorAt = 0
  }

  _sampled() {
    if (this.config.sampleRate >= 1) return true
    if (this.config.sampleRate <= 0) return false
    return this.random() < this.config.sampleRate
  }

  recordSpan(span) {
    if (!this.config.enabled || !span || typeof span !== 'object') return null
    const now = this.now()
    const end = Number(span.endTimeMs) || now
    const start = Number(span.startTimeMs) || end
    const row = {
      traceId: String(span.traceId || randomBytes(16).toString('hex')),
      spanId: String(span.spanId || randomBytes(8).toString('hex')),
      ...(span.parentSpanId ? { parentSpanId: String(span.parentSpanId) } : {}),
      name: String(span.name || 'dsh.llm.request').slice(0, 120),
      kind: Number.isFinite(Number(span.kind)) ? Number(span.kind) : 1,
      startTimeUnixNano: String(Math.max(0, Math.round(start * 1e6))),
      endTimeUnixNano: String(Math.max(0, Math.round(Math.max(start, end) * 1e6))),
      attributes: attributesOf(span.attributes),
      status: { code: span.error ? 2 : 1 },
    }
    if (this.buffer.length >= MAX_BUFFER) {
      this.buffer.shift()
      this.stats.dropped += 1
    }
    this.buffer.push(row)
    this.stats.queued += 1
    return row
  }

  recordRequest(input = {}) {
    if (!this.config.enabled) return null
    if (!this._sampled()) {
      this.stats.skipped += 1
      return null
    }
    this.stats.sampled += 1
    const traceId = randomBytes(16).toString('hex')
    const rootSpanId = randomBytes(8).toString('hex')
    const start = Number(input.startTimeMs) || (this.now() - Math.max(0, Number(input.totalMs) || 0))
    const end = Number(input.endTimeMs) || this.now()
    const attrs = {
      vendor: input.vendor || input.provider || '',
      model: input.model || '',
      'http.status_code': Number(input.status) || 0,
      ttft_ms: input.ttftMs == null ? null : Number(input.ttftMs),
      fallback_index: Number(input.fallbackIndex) || 0,
      cache_hit: input.cacheHit === true,
    }
    const root = this.recordSpan({ traceId, spanId: rootSpanId, name: 'dsh.llm.request', kind: 1, startTimeMs: start, endTimeMs: end, attributes: attrs, error: input.outcome === 'error' })
    const attempt = this.recordSpan({
      traceId, spanId: randomBytes(8).toString('hex'), parentSpanId: rootSpanId,
      name: 'dsh.upstream.attempt', kind: 3, startTimeMs: start, endTimeMs: end, attributes: attrs, error: input.outcome === 'error',
    })
    this.recordSpan({
      traceId, spanId: randomBytes(8).toString('hex'), parentSpanId: rootSpanId,
      name: 'dsh.route.select', kind: 1, startTimeMs: start, endTimeMs: start,
      attributes: { vendor: attrs.vendor, model: attrs.model, fallback_index: attrs.fallback_index, cache_hit: attrs.cache_hit },
    })
    return { root, attempt }
  }

  payload(spans) {
    return {
      resourceSpans: [{
        resource: {
          attributes: attributesOf({ 'service.name': this.config.serviceName }),
        },
        scopeSpans: [{
          scope: { name: 'dsh-subscriptions' },
          spans,
        }],
      }],
    }
  }

  async flush({ fetchImpl = this.fetchImpl, force = false } = {}) {
    if (!this.config.enabled) return { ok: true, sent: 0, skipped: true }
    if (!this.buffer.length) return { ok: true, sent: 0 }
    const checked = validateOutboundUrl(this.config.endpoint)
    if (!checked.ok) {
      const dropped = this.buffer.length
      this.buffer = []
      this.stats.failed += dropped
      this.stats.dropped += dropped
      return { ok: false, sent: 0, error: checked.reason }
    }
    const batchSize = force ? Math.max(1, this.buffer.length) : this.config.batchSize
    const batch = this.buffer.splice(0, batchSize)
    const headers = { 'content-type': 'application/json', ...headersFromEnv(this.config.headersEnv, this.env) }
    try {
      const res = await fetchImpl(checked.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(this.payload(batch)),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      })
      if (!res || !res.ok) throw new Error('collector HTTP ' + (res && res.status ? res.status : 'error'))
      this.stats.sent += batch.length
      this.stats.batches += 1
      return { ok: true, sent: batch.length, status: res.status || 200 }
    } catch (err) {
      this.stats.failed += batch.length
      const now = this.now()
      if (now - this.lastErrorAt >= ERROR_LOG_COOLDOWN_MS) {
        this.lastErrorAt = now
        ignoreError('otel-exporter.js: collector unavailable, batch dropped', err)
      }
      return { ok: false, sent: 0, error: String(err && err.message || err).slice(0, 160) }
    }
  }

  getStats() {
    return { ...this.stats, buffered: this.buffer.length }
  }
}

function ignoreErr(label) {
  return (err) => ignoreError(label, err)
}

export const defaultOtelExporter = new OtelExporter()
