import { diagnoseVendorError, DOCTOR_CODES } from './doctor.js'
import { maskSecrets } from './mask.js'

/**
 * #1180: turn request history into a short, actionable incident feed. The
 * classifier is deliberately deterministic: the UI and CLI must agree on why a
 * request failed and what the next step is.
 */

const NETWORK_RE = /(econn(reset|refused|aborted)|etimedout|enotfound|eai_again|socket hang up|fetch failed|network error|tls|certificate|self[- ]signed)/i
const PROXY_RE = /(proxy|socks|tunnel|cloudflare|cf-ray|geo[- ]?block|region)/i
const CONFIG_RE = /(missing client id|client id|not configured|no credentials|unknown provider|invalid provider|configuration)/i

function asText(value) {
  if (!value) return ''
  return maskSecrets(String(value)).replace(/\s+/g, ' ').trim().slice(0, 240)
}

function causeFromDoctor(code) {
  if (code === DOCTOR_CODES.TOKEN_EXPIRED || code === DOCTOR_CODES.TOKEN_REVOKED || code === DOCTOR_CODES.MISSING_SCOPE) {
    return { cause: 'auth', action: 'reauth', severity: 'bad' }
  }
  if (code === DOCTOR_CODES.QUOTA_EXHAUSTED) return { cause: 'quota', action: 'wait', severity: 'warn' }
  if (code === DOCTOR_CODES.RATE_LIMIT) return { cause: 'rate_limit', action: 'wait', severity: 'warn' }
  if (code === DOCTOR_CODES.PROXY_ERROR || code === DOCTOR_CODES.GEO_BLOCKED) {
    return { cause: 'proxy', action: 'diagnostics', severity: 'warn' }
  }
  return null
}

/**
 * Classify one history row. Returns null for a healthy request.
 *
 * @param {object} entry history row
 * @param {number} [nowMs]
 * @returns {object|null}
 */
export function classifyIncident(entry, nowMs = Date.now()) {
  if (!entry || typeof entry !== 'object') return null
  const status = Number(entry.status) || 0
  const failed = entry.outcome === 'error' || entry.outcome === 'runaway' || status >= 400
    || (status === 0 && Boolean(entry.error || entry.reason))
  const fallback = entry.kind === 'cascade'
    || (entry.decisionTrace && entry.decisionTrace.finalOutcome === 'cascade_fallback')
    || entry.outcome === 'fallback'
  if (!failed && !fallback) return null

  const text = asText(entry.error || entry.reason || '')
  const doctor = failed ? diagnoseVendorError({ message: text, status }, entry.provider) : null
  let classified = doctor ? causeFromDoctor(doctor.code) : null

  if (!classified && /client_outdated|no longer supported|latest version/i.test(text)) {
    classified = { cause: 'client', action: 'update', severity: 'bad' }
  }
  if (!classified && PROXY_RE.test(text)) classified = { cause: 'proxy', action: 'diagnostics', severity: 'warn' }
  if (!classified && NETWORK_RE.test(text)) classified = { cause: 'network', action: 'test', severity: 'warn' }
  if (!classified && CONFIG_RE.test(text)) classified = { cause: 'config', action: 'settings', severity: 'bad' }
  if (!classified && status === 429) classified = { cause: 'rate_limit', action: 'wait', severity: 'warn' }
  if (!classified && status >= 500) classified = { cause: 'vendor', action: 'diagnostics', severity: 'warn' }
  if (!classified && failed) classified = { cause: 'unknown', action: 'diagnostics', severity: 'warn' }

  if (!failed && fallback) classified = { cause: 'fallback', action: 'test', severity: 'info' }

  const ts = Number(entry.ts) || nowMs
  const ref = String(entry.ref || entry.accountRef || '')
  const provider = String(entry.provider || '')
  return {
    id: ts + ':' + ref + ':' + (status || '?') + ':' + classified.cause,
    ts,
    provider,
    ref,
    model: entry.model || '',
    status: status || null,
    cause: classified.cause,
    action: classified.action,
    severity: classified.severity,
    kind: entry.kind || 'request',
    ms: entry.ms != null ? Number(entry.ms) : null,
    error: text,
    recovered: !failed && fallback,
    doctorCode: doctor ? doctor.code : null,
  }
}

/**
 * Newest-first incident feed, de-duplicated by the natural row id.
 *
 * @param {object[]} entries
 * @param {{limit?: number, nowMs?: number}} [options]
 */
export function buildIncidentFeed(entries, { limit = 20, nowMs = Date.now() } = {}) {
  const seen = new Set()
  const out = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    const incident = classifyIncident(entry, nowMs)
    if (!incident || seen.has(incident.id)) continue
    seen.add(incident.id)
    out.push(incident)
    if (out.length >= Math.max(1, Math.min(Number(limit) || 20, 100))) break
  }
  return out
}
