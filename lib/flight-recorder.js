import { ignoreError } from './catch-log.js'
import { maskSecrets } from './mask.js'
import { sanitizeSecrets } from './secret-scan.js'

/**
 * #1267: Flight Recorder.
 *
 * A RAM-only ring buffer of the last failed or anomalous exchanges. Entries
 * exist to make a bug report possible without asking the user to enable debug
 * logs and hand-clean tokens out of them.
 *
 * Privacy contract:
 *  - `shape-only` (default) stores roles, character counts and tool names.
 *    Prompt and completion text never enter the buffer.
 *  - `redacted-full` may store sanitized message text, truncated to
 *    `maxBodyBytes`.
 *  - Every error body, SSE tail, header value and endpoint passes through
 *    `sanitizeSecrets` and `maskSecrets` before storage.
 *  - Response headers are restricted to a strict whitelist.
 *
 * Reliability contract: recording failures are swallowed with `ignoreError`;
 * the request path must never see them.
 */

export const FLIGHT_RECORDER_DEFAULTS = Object.freeze({
  enabled: true,
  mode: 'shape-only',
  maxEntries: 50,
  maxBodyBytes: 16384,
})

const MODES = new Set(['shape-only', 'redacted-full'])
const ALLOWED_HEADERS = /^(content-type|x-request-id|retry-after|cf-ray|x-ratelimit-[a-z0-9-]+)$/i
const MAX_HEADER_VALUE = 256
const MAX_ERROR_TEXT = 2000
const MAX_SHAPE_MESSAGES = 100
const MAX_TOOL_NAMES = 50
const MAX_ENDPOINT = 300
const REASONS = new Set(['http_error', 'network_error', 'sse_abort', 'invalid_tool_call', 'debug_mark'])

function clampInt(value, fallback, min, max) {
  const number = Math.round(Number(value))
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

function sanitizeText(value) {
  if (value == null) return ''
  return sanitizeSecrets(maskSecrets(String(value)))
}

function truncateBytes(value, maxBytes) {
  const text = String(value ?? '')
  const buffer = Buffer.from(text, 'utf8')
  if (buffer.length <= maxBytes) return { text, truncated: false, bytes: buffer.length }
  // Never cut inside a multi-byte UTF-8 sequence: the replacement character
  // would push the stored body back above maxBodyBytes.
  let end = maxBytes
  while (end > 0 && (buffer[end] & 0xC0) === 0x80) end -= 1
  const cut = buffer.subarray(0, end).toString('utf8')
  return { text: cut, truncated: true, bytes: buffer.length }
}

function safeEndpoint(value) {
  const raw = String(value || '')
  if (!raw) return ''
  try {
    const url = new URL(raw)
    // Drop userinfo, query and fragment: access tokens often ride in the query.
    return (url.protocol + '//' + url.host + url.pathname).slice(0, MAX_ENDPOINT)
  } catch (err) {
    ignoreError('flight-recorder.js: endpoint is not a URL, sanitizing as text', err)
    return sanitizeText(raw).slice(0, MAX_ENDPOINT)
  }
}

function messageText(message) {
  const content = message && message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      if (typeof part === 'string') return part
      if (part && typeof part.text === 'string') return part.text
      return ''
    })
    .join('')
}

function toolNameOf(tool) {
  if (!tool || typeof tool !== 'object') return ''
  return String(tool.name || (tool.function && tool.function.name) || '')
}

/** Metadata-only request shape: no raw prompt text by construction. */
export function requestShapeOf(messages, tools) {
  const list = Array.isArray(messages) ? messages : []
  const roles = {}
  const messageChars = []
  let totalChars = 0
  let hasImages = false
  for (let index = 0; index < list.length && messageChars.length < MAX_SHAPE_MESSAGES; index += 1) {
    const message = list[index]
    if (!message || typeof message !== 'object') continue
    const role = String(message.role || 'unknown').slice(0, 32)
    roles[role] = (roles[role] || 0) + 1
    const text = messageText(message)
    messageChars.push(text.length)
    totalChars += text.length
    if (Array.isArray(message.content) && message.content.some((part) => part && /image|audio|video/i.test(String(part.type || '')))) {
      hasImages = true
    }
    if (message.images || message.attachments) hasImages = true
  }
  const toolList = Array.isArray(tools) ? tools : []
  const toolNames = toolList.map(toolNameOf).filter(Boolean)
  return {
    messageCount: list.length,
    roles,
    messageChars,
    totalChars,
    hasImages,
    toolCount: toolList.length,
    toolNames: toolNames.slice(0, MAX_TOOL_NAMES),
  }
}

function whitelistedHeaders(headers) {
  const out = {}
  if (!headers || typeof headers !== 'object') return out
  const visit = (name, value) => {
    const key = String(name || '').toLowerCase()
    if (!ALLOWED_HEADERS.test(key)) return
    if (Array.isArray(value)) value = value.join(', ')
    out[key] = sanitizeText(value).slice(0, MAX_HEADER_VALUE)
  }
  if (typeof headers.forEach === 'function' && typeof headers.entries === 'function') {
    headers.forEach((value, name) => visit(name, value))
  } else {
    for (const [name, value] of Object.entries(headers)) visit(name, value)
  }
  return out
}

function sanitizeDeep(value) {
  if (typeof value === 'string') return sanitizeText(value)
  if (Array.isArray(value)) return value.map(sanitizeDeep)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = sanitizeDeep(item)
    return out
  }
  return value
}

export class FlightRecorder {
  constructor(config = {}) {
    this.configure(config)
    /** @type {Array<object>} */
    this.entries = []
    this._nextId = 1
  }

  configure(config = {}) {
    const next = config && typeof config === 'object' ? config : {}
    this.enabled = next.enabled !== false
    this.mode = MODES.has(String(next.mode)) ? String(next.mode) : FLIGHT_RECORDER_DEFAULTS.mode
    this.maxEntries = clampInt(next.maxEntries, FLIGHT_RECORDER_DEFAULTS.maxEntries, 1, 500)
    this.maxBodyBytes = clampInt(next.maxBodyBytes, FLIGHT_RECORDER_DEFAULTS.maxBodyBytes, 256, 1024 * 1024)
    if (Array.isArray(this.entries) && this.entries.length > this.maxEntries) {
      this.entries.length = this.maxEntries
    }
    return this
  }

  get size() {
    return this.entries.length
  }

  /**
   * Record one failed/anomalous exchange. Never throws.
   *
   * @param {object} failure
   * @param {string} [failure.vendor]
   * @param {string} [failure.accountRef]
   * @param {string} [failure.model]
   * @param {string} [failure.endpoint]
   * @param {string} [failure.method]
   * @param {object} [failure.timings]
   * @param {Array<object>} [failure.messages]
   * @param {Array<object>} [failure.tools]
   * @param {number|null} [failure.responseStatus]
   * @param {object} [failure.responseHeaders]
   * @param {string} [failure.errorBody]
   * @param {string} [failure.sseTail]
   * @param {object} [failure.error]
   * @param {string} [failure.reason]
   * @param {number} [failure.nowMs]
   */
  recordFailure(failure = {}) {
    if (!this.enabled) return undefined
    try {
      const status = Number(failure.responseStatus)
      const responseStatus = Number.isFinite(status) ? status : null
      const requestedReason = String(failure.reason || '')
      let reason = REASONS.has(requestedReason) ? requestedReason : null
      if (!reason && responseStatus != null && responseStatus >= 400) reason = 'http_error'
      if (!reason && failure.error) reason = 'network_error'
      if (!reason) return undefined

      const nowMs = Number(failure.nowMs) || Date.now()
      const shape = requestShapeOf(failure.messages, failure.tools)
      // A model SSE tail can contain generated text, not only an upstream
      // error. Shape-only must never persist it; redacted-full may, after the
      // same secret/PII scrubber as every other field.
      const bodySource = failure.errorBody ?? (this.mode === 'redacted-full' ? failure.sseTail : '')
      const body = truncateBytes(sanitizeText(bodySource ?? ''), this.maxBodyBytes)
      let requestBody = null
      let requestBodyTruncated = false
      if (this.mode === 'redacted-full' && (Array.isArray(failure.messages) || Array.isArray(failure.tools))) {
        const serialized = truncateBytes(
          sanitizeText(JSON.stringify({ messages: failure.messages || [], tools: failure.tools || [] })),
          this.maxBodyBytes,
        )
        requestBody = serialized.text
        requestBodyTruncated = serialized.truncated
      }

      const timings = failure.timings && typeof failure.timings === 'object' ? failure.timings : {}
      const error = failure.error && typeof failure.error === 'object'
        ? {
          code: sanitizeText(failure.error.code || '').slice(0, 80),
          message: sanitizeText(failure.error.message || failure.error || '').slice(0, MAX_ERROR_TEXT),
        }
        : (failure.error ? { code: '', message: sanitizeText(failure.error).slice(0, MAX_ERROR_TEXT) } : null)

      const entry = {
        id: 'fr-' + nowMs.toString(36) + '-' + this._nextId++,
        timestamp: new Date(nowMs).toISOString(),
        vendor: sanitizeText(failure.vendor || '').slice(0, 64),
        accountRef: sanitizeText(failure.accountRef || '').slice(0, 128),
        model: sanitizeText(failure.model || '').slice(0, 128),
        endpoint: safeEndpoint(failure.endpoint),
        method: sanitizeText(failure.method || 'POST').slice(0, 16).toUpperCase(),
        timings: {
          dnsMs: Number.isFinite(Number(timings.dnsMs)) ? Number(timings.dnsMs) : null,
          connectMs: Number.isFinite(Number(timings.connectMs)) ? Number(timings.connectMs) : null,
          ttftMs: Number.isFinite(Number(timings.ttftMs)) ? Number(timings.ttftMs) : null,
          totalMs: Number.isFinite(Number(timings.totalMs)) ? Number(timings.totalMs) : null,
        },
        requestShape: shape,
        ...(this.mode === 'redacted-full' ? { requestBody, requestBodyTruncated } : {}),
        responseStatus,
        responseHeaders: whitelistedHeaders(failure.responseHeaders),
        reason,
        error,
        errorBody: body.text,
        errorBodyTruncated: body.truncated,
        errorBodyBytes: body.bytes,
        mode: this.mode,
      }
      this.entries.unshift(entry)
      while (this.entries.length > this.maxEntries) this.entries.pop()
      return entry
    } catch (err) {
      ignoreError('flight-recorder.js: recording must never affect the request', err)
      return undefined
    }
  }

  list({ limit = this.maxEntries } = {}) {
    try {
      const max = clampInt(limit, this.maxEntries, 1, 500)
      return this.entries.slice(0, max).map((entry) => ({
        id: entry.id,
        timestamp: entry.timestamp,
        vendor: entry.vendor,
        accountRef: entry.accountRef,
        model: entry.model,
        endpoint: entry.endpoint,
        method: entry.method,
        reason: entry.reason,
        responseStatus: entry.responseStatus,
        durationMs: entry.timings.totalMs,
        errorCode: entry.error ? entry.error.code : '',
        mode: entry.mode,
      }))
    } catch (err) {
      ignoreError('flight-recorder.js: list failed', err)
      return []
    }
  }

  get(id) {
    try {
      const wanted = String(id || '')
      const entry = this.entries.find((candidate) => candidate.id === wanted)
      return entry ? JSON.parse(JSON.stringify(entry)) : null
    } catch (err) {
      ignoreError('flight-recorder.js: get failed', err)
      return null
    }
  }

  clear() {
    const removed = this.entries.length
    this.entries = []
    return removed
  }

  /**
   * Build a sanitized bug-report bundle. `context` adds versions and routing
   * parameters from the caller; the entry itself is already sanitized.
   */
  exportSanitizedBundle(id, context = {}) {
    try {
      const entry = this.get(id)
      if (!entry) return null
      const bundle = {
        format: 'dsh-subscriptions-flight-recorder',
        formatVersion: 1,
        generatedAt: new Date().toISOString(),
        plugin: '@goodandready/dsh-subscriptions',
        pluginVersion: String(context.pluginVersion || ''),
        runtime: {
          node: process.version,
          platform: process.platform,
          arch: process.arch,
        },
        routing: {
          provider: entry.vendor,
          model: entry.model,
          accountRef: entry.accountRef,
          strategy: String(context.rotationStrategy || ''),
          qualitySentinel: context.qualitySentinelEnabled !== false,
        },
        recorder: {
          mode: this.mode,
          maxEntries: this.maxEntries,
          maxBodyBytes: this.maxBodyBytes,
        },
        entry: sanitizeDeep(entry),
      }
      bundle.markdown = renderMarkdown(bundle)
      return bundle
    } catch (err) {
      ignoreError('flight-recorder.js: export failed', err)
      return null
    }
  }
}

function renderMarkdown(bundle) {
  const entry = bundle.entry
  const lines = [
    '# dsh-subscriptions failure report',
    '',
    '- Plugin: `' + bundle.plugin + (bundle.pluginVersion ? '@' + bundle.pluginVersion : '') + '`',
    '- Generated: ' + bundle.generatedAt,
    '- Node: ' + bundle.runtime.node + ' (' + bundle.runtime.platform + '/' + bundle.runtime.arch + ')',
    '- Recorder mode: ' + bundle.recorder.mode,
    '',
    '## Exchange',
    '',
    '| Field | Value |',
    '| --- | --- |',
    '| id | ' + entry.id + ' |',
    '| timestamp | ' + entry.timestamp + ' |',
    '| vendor | ' + entry.vendor + ' |',
    '| account | ' + entry.accountRef + ' |',
    '| model | ' + entry.model + ' |',
    '| endpoint | ' + entry.endpoint + ' |',
    '| method | ' + entry.method + ' |',
    '| status | ' + String(entry.responseStatus) + ' |',
    '| reason | ' + entry.reason + ' |',
    '| totalMs | ' + String(entry.timings.totalMs) + ' |',
    '| ttftMs | ' + String(entry.timings.ttftMs) + ' |',
    '',
    '## Request shape',
    '',
    '```json',
    JSON.stringify(entry.requestShape, null, 2),
    '```',
    '',
    '## Response headers (whitelist)',
    '',
    '```json',
    JSON.stringify(entry.responseHeaders, null, 2),
    '```',
    '',
    '## Error body',
    '',
    '```',
    entry.errorBody || '',
    '```',
    '',
  ]
  return lines.join('\n')
}

export const defaultFlightRecorder = new FlightRecorder()
