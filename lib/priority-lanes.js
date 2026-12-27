/**
 * #1260: priority lanes and quota reservations.
 *
 * Interactive traffic keeps the account/tier it would normally get. Non-
 * interactive lanes (subagent, background/cron) are gated by the remaining
 * account window: below the reserve floor they downgrade to the configured
 * target, queue or fail with a stable `lane_quota_reserved` error. Unknown
 * callers are always interactive so a live user is never locked out.
 */

export const PRIORITY_LANES_DEFAULTS = Object.freeze({
  enabled: false,
  reserveForInteractivePct: 30,
  agingMs: 30_000,
  agingBoost: 1000,
  queueTimeoutMs: 0,
  lanes: {
    interactive: { priority: 100, maxSharePct: 100, onExhausted: 'reject', downgradeTarget: '' },
    subagent: { priority: 50, maxSharePct: 70, onExhausted: 'downgrade', downgradeTarget: '' },
    background: { priority: 10, maxSharePct: 40, onExhausted: 'downgrade', downgradeTarget: '' },
  },
})

const LANE_ALIASES = new Map([
  ['interactive', 'interactive'],
  ['user', 'interactive'],
  ['chat', 'interactive'],
  ['foreground', 'interactive'],
  ['subagent', 'subagent'],
  ['sub-agent', 'subagent'],
  ['agent', 'subagent'],
  ['background', 'background'],
  ['cron', 'background'],
  ['scheduled', 'background'],
  ['batch', 'background'],
  ['bg', 'background'],
])

function numberOr(value, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function normalizeLaneConfig(raw, fallback) {
  const src = raw && typeof raw === 'object' ? raw : {}
  return {
    priority: Math.floor(numberOr(src.priority, fallback.priority, 0, 100000)),
    maxSharePct: numberOr(src.maxSharePct, fallback.maxSharePct, 0, 100),
    onExhausted: ['downgrade', 'queue', 'reject'].includes(String(src.onExhausted || '').toLowerCase())
      ? String(src.onExhausted).toLowerCase()
      : fallback.onExhausted,
    downgradeTarget: String(src.downgradeTarget || fallback.downgradeTarget || '').trim(),
  }
}

export function normalizeQuotaLanesConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const lanesSrc = src.lanes && typeof src.lanes === 'object' ? src.lanes : {}
  return {
    enabled: src.enabled === true,
    reserveForInteractivePct: numberOr(src.reserveForInteractivePct, PRIORITY_LANES_DEFAULTS.reserveForInteractivePct, 0, 100),
    agingMs: Math.floor(numberOr(src.agingMs, PRIORITY_LANES_DEFAULTS.agingMs, 0)),
    agingBoost: Math.floor(numberOr(src.agingBoost, PRIORITY_LANES_DEFAULTS.agingBoost, 0)),
    queueTimeoutMs: Math.floor(numberOr(src.queueTimeoutMs, PRIORITY_LANES_DEFAULTS.queueTimeoutMs, 0)),
    lanes: Object.fromEntries(['interactive', 'subagent', 'background'].map((lane) => [
      lane,
      normalizeLaneConfig(lanesSrc[lane], PRIORITY_LANES_DEFAULTS.lanes[lane]),
    ])),
  }
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return ''
  const wanted = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === wanted && value != null) return String(Array.isArray(value) ? value[0] : value)
  }
  return ''
}

/**
 * Classify a request into a lane. Explicit `lane`/`priority`/metadata/headers
 * win; unknown callers default to interactive.
 * @param {any} options
 * @returns {'interactive'|'subagent'|'background'}
 */
export function classifyLane(options = {}) {
  if (!options || typeof options !== 'object') return 'interactive'
  const candidates = []
  if (typeof options.lane === 'string') candidates.push(options.lane)
  if (typeof options.priority === 'string') candidates.push(options.priority)
  if (options.metadata && typeof options.metadata === 'object') {
    if (typeof options.metadata.lane === 'string') candidates.push(options.metadata.lane)
    if (typeof options.metadata.priority === 'string') candidates.push(options.metadata.priority)
  }
  const headers = { ...(options.requestHeaders || {}), ...(options.headers || {}) }
  for (const name of ['x-dsh-lane', 'x-dsh-priority', 'x-lane', 'x-request-priority']) {
    const value = headerValue(headers, name)
    if (value) candidates.push(value)
  }
  for (const raw of candidates) {
    const mapped = LANE_ALIASES.get(String(raw || '').trim().toLowerCase())
    if (mapped) return /** @type {'interactive'|'subagent'|'background'} */ (mapped)
  }
  if (options.background === true || options.cron === true || options.scheduled === true) return 'background'
  if (options.subagent === true || options.isSubagent === true || options.parentSessionId || options.parent_session_id) return 'subagent'
  return 'interactive'
}

export function laneConfigFor(config, lane) {
  const cfg = normalizeQuotaLanesConfig(config)
  const key = LANE_ALIASES.get(String(lane || '').trim().toLowerCase()) || 'interactive'
  return { cfg, lane: key, laneConfig: cfg.lanes[key] }
}

/** Minimum remaining percent required before a non-interactive lane may spend. */
export function laneReserveFloor(config, lane) {
  const { cfg, lane: key, laneConfig } = laneConfigFor(config, lane)
  if (!cfg.enabled || key === 'interactive') return 0
  const shareFloor = laneConfig.maxSharePct < 100 ? 100 - laneConfig.maxSharePct : 0
  return Math.max(cfg.reserveForInteractivePct, shareFloor)
}

/**
 * Decide whether a request may use an account with the given remaining quota.
 * `remainingPercent` null/unknown never blocks.
 * @param {{ config?: any, lane?: string, remainingPercent?: number|null, downgradeAttempted?: boolean }} input
 */
export function evaluateLaneRequest(input = {}) {
  const { cfg, lane, laneConfig } = laneConfigFor(input.config, input.lane)
  if (!cfg.enabled || lane === 'interactive') {
    return { allowed: true, lane, reason: null, action: 'allow', remainingPercent: input.remainingPercent ?? null, floor: 0 }
  }
  const floor = laneReserveFloor(cfg, lane)
  const remaining = input.remainingPercent == null ? null : Number(input.remainingPercent)
  if (remaining == null || !Number.isFinite(remaining) || remaining > floor) {
    return { allowed: true, lane, reason: null, action: 'allow', remainingPercent: remaining, floor }
  }
  let action = laneConfig.onExhausted
  if (action === 'downgrade' && (input.downgradeAttempted || !laneConfig.downgradeTarget)) action = 'reject'
  return {
    allowed: false,
    lane,
    reason: 'lane_quota_reserved',
    action,
    downgradeTarget: action === 'downgrade' ? laneConfig.downgradeTarget : '',
    remainingPercent: remaining,
    floor,
  }
}

export function laneQuotaError(decision, retryAfterMs = 0) {
  const err = /** @type {Error & { code: string, status: number, lane?: string, retryAfterMs?: number, decision?: any }} */ (
    new Error('quota reserve for interactive traffic reached' + (decision && decision.lane ? ' (' + decision.lane + ' lane)' : ''))
  )
  err.code = 'LANE_QUOTA_RESERVED'
  err.status = 429
  err.lane = decision && decision.lane
  err.retryAfterMs = Math.max(0, Number(retryAfterMs) || 0)
  err.decision = decision || null
  return err
}

export function lanePriority(config, lane) {
  const { cfg, laneConfig } = laneConfigFor(config, lane)
  return cfg.enabled ? laneConfig.priority : 0
}

/**
 * Per-lane usage breakdown for history rows / analytics.
 * Missing lane on old history rows is treated as interactive.
 */
export function summarizeLaneUsage(entries = []) {
  const out = {
    interactive: { requests: 0, errors: 0, tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
    subagent: { requests: 0, errors: 0, tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
    background: { requests: 0, errors: 0, tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
  }
  let totalRequests = 0
  for (const row of Array.isArray(entries) ? entries : []) {
    if (!row || typeof row !== 'object') continue
    totalRequests += 1
    const lane = LANE_ALIASES.get(String(row.lane || '').trim().toLowerCase()) || 'interactive'
    const bucket = out[lane]
    bucket.requests += 1
    if (row.outcome === 'error' || Number(row.status) >= 400) bucket.errors += 1
    const input = Number(row.inputTokens || (row.tokens && row.tokens.prompt) || 0) || 0
    const output = Number(row.outputTokens || (row.tokens && row.tokens.completion) || 0) || 0
    const cacheRead = Number(row.cacheReadTokens || (row.tokens && row.tokens.cacheRead) || 0) || 0
    bucket.inputTokens += input
    bucket.outputTokens += output
    bucket.cacheReadTokens += cacheRead
    bucket.tokens += input + output + cacheRead
  }
  return {
    ...out,
    totalRequests,
    shares: Object.fromEntries(Object.keys(out).map((lane) => [
      lane,
      totalRequests > 0 ? Math.round((out[lane].requests / totalRequests) * 1000) / 10 : 0,
    ])),
  }
}

export function laneStatusSummary(config, entries = []) {
  const cfg = normalizeQuotaLanesConfig(config)
  return {
    enabled: cfg.enabled,
    reserveForInteractivePct: cfg.reserveForInteractivePct,
    lanes: Object.fromEntries(Object.entries(cfg.lanes).map(([lane, value]) => [lane, {
      ...value,
      floorPct: laneReserveFloor(cfg, lane),
    }])),
    usage: summarizeLaneUsage(entries),
  }
}
