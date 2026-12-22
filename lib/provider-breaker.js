/**
 * Provider-wide circuit breaker.
 *
 * Account-level cooldowns answer "this seat is bad". This module answers a
 * different question: "the vendor itself is failing right now". It only trips
 * on explicit upstream 5xx/overload evidence from at least two distinct
 * accounts, never on 401/402/403/429 or local network errors. When open, the
 * rotation engine falls through to its existing cascade/Ollama fallback
 * instead of cooling down every healthy seat.
 */

export const PROVIDER_BREAKER_DEFAULTS = Object.freeze({
  windowMs: 120_000,
  minFailures: 3,
  minAccounts: 2,
  minFailureRatio: 0.5,
  cooldownMs: 120_000,
  maxOpenMs: 15 * 60_000,
  maxEvents: 48,
  halfOpenGraceMs: 30_000,
})

const LOCAL_NETWORK_RE = /^(NETWORK|TIMEOUT|ABORT|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|TLS)/i
const UPSTREAM_CODE_RE = /(internalserver|serviceunavailable|service_unavailable|overload|server_error|unavailable)/i

function transientProviderFailure(entry) {
  if (!entry || entry.outcome === 'success' || entry.outcome === 'cancel') return false
  const status = Number(entry.status) || 0
  const code = String(entry.code || '')
  if (LOCAL_NETWORK_RE.test(code)) return false
  if (status >= 500 && status <= 599) return true
  return UPSTREAM_CODE_RE.test(code)
}

function providerOf(entry) {
  return String((entry && entry.provider) || '').trim().toLowerCase()
}

function refOf(entry) {
  return String((entry && (entry.ref || entry.accountRef)) || 'unknown')
}

export function createProviderBreaker(options = {}) {
  const config = { ...PROVIDER_BREAKER_DEFAULTS, ...(options || {}) }
  /** @type {Map<string, {events: any[], state: string, until: number, probeAt: number, openedAt: number, reason: string}>} */
  const providers = new Map()

  function bucket(provider) {
    let entry = providers.get(provider)
    if (!entry) {
      entry = { events: [], state: 'closed', until: 0, probeAt: 0, openedAt: 0, reason: '' }
      providers.set(provider, entry)
    }
    return entry
  }

  function trim(entry, now) {
    const cutoff = now - config.windowMs
    entry.events = entry.events.filter((event) => event.at >= cutoff).slice(-config.maxEvents)
  }

  function evaluate(provider, entry, now) {
    trim(entry, now)
    const events = entry.events
    const failures = events.filter((event) => event.failed)
    const refs = new Set(failures.map((event) => event.ref))
    const ratio = events.length ? failures.length / events.length : 0
    if (failures.length < config.minFailures || refs.size < config.minAccounts || ratio < config.minFailureRatio) return
    entry.state = 'open'
    entry.reason = 'upstream_5xx'
    entry.until = now + config.cooldownMs
    entry.openedAt = entry.openedAt || now
    if (entry.until - entry.openedAt > config.maxOpenMs) entry.until = entry.openedAt + config.maxOpenMs
    entry.probeAt = 0
  }

  /**
   * Record one request outcome.
   * @param {{provider?: string, ref?: string, accountRef?: string, status?: number, code?: string, outcome?: string, at?: number}} input
   */
  function observe(input = {}) {
    const provider = providerOf(input)
    if (!provider) return
    const now = Number(input.at) || Date.now()
    const entry = bucket(provider)
    if (input.outcome === 'success') {
      entry.state = 'closed'
      entry.events = []
      entry.until = 0
      entry.openedAt = 0
      entry.reason = ''
      entry.probeAt = 0
      return
    }
    const failed = transientProviderFailure(input)
    if (!failed) return
    entry.events.push({ at: now, ref: refOf(input), status: Number(input.status) || 0, code: String(input.code || ''), failed: true })
    if (entry.state === 'half-open') {
      entry.state = 'open'
      entry.reason = 'upstream_5xx'
      entry.until = now + config.cooldownMs
      entry.openedAt = entry.openedAt || now
      entry.probeAt = 0
      return
    }
    if (entry.state === 'open') return
    evaluate(provider, entry, now)
  }

  /**
   * @param {string} provider
   * @param {number} [now]
   * @returns {{allowed: boolean, state: string, until?: number, retryAfterMs?: number, reason?: string}}
   */
  function allow(provider, now = Date.now()) {
    const key = String(provider || '').trim().toLowerCase()
    if (!key) return { allowed: true, state: 'closed' }
    const entry = providers.get(key)
    if (!entry || entry.state === 'closed') return { allowed: true, state: 'closed' }
    if (entry.state === 'open' && now >= entry.until) {
      entry.state = 'half-open'
      entry.probeAt = now
      return { allowed: true, state: 'half-open' }
    }
    if (entry.state === 'half-open') {
      // One probe at a time; if it hangs, allow the next one after the grace.
      if (entry.probeAt && now - entry.probeAt < config.halfOpenGraceMs) {
        return { allowed: false, state: 'half-open', until: entry.probeAt + config.halfOpenGraceMs, retryAfterMs: Math.max(0, entry.probeAt + config.halfOpenGraceMs - now) }
      }
      entry.probeAt = now
      return { allowed: true, state: 'half-open' }
    }
    return {
      allowed: false,
      state: entry.state,
      until: entry.until,
      retryAfterMs: Math.max(0, entry.until - now),
      reason: entry.reason || 'upstream_5xx',
    }
  }

  /** @param {number} [now] */
  function snapshot(now = Date.now()) {
    const out = []
    for (const [provider, entry] of providers.entries()) {
      if (entry.state === 'closed') continue
      out.push({
        provider,
        state: entry.state,
        until: entry.until || null,
        retryAfterMs: entry.until ? Math.max(0, entry.until - now) : 0,
        reason: entry.reason || 'upstream_5xx',
        failures: entry.events.filter((event) => event.failed !== false).length,
        accounts: new Set(entry.events.map((event) => event.ref)).size,
      })
    }
    return out
  }

  function reset(provider) {
    if (provider == null) providers.clear()
    else providers.delete(String(provider).trim().toLowerCase())
  }

  return { observe, allow, snapshot, reset, config }
}

export const providerBreaker = createProviderBreaker()
