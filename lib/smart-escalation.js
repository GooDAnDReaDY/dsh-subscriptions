// #1269: Smart Escalation. Start on the configured economy model and move one
// step up to the paired flagship only after a turn proves that the economy
// model struggled. The decision is made before a stream starts, because a
// generated text prefix cannot be taken back without duplicating output.
import { ignoreError } from './catch-log.js'
import { isQuarantined } from './quarantine.js'
import { accountCatalogHasModel } from './routing-reliability.js'
import { modelFamily } from './rotate.js'

export const ESCALATION_REASON_MALFORMED = 'malformed_tool_call'
export const ESCALATION_REASON_TOOL_LOOP = 'tool_loop'
export const ESCALATION_REASON_EMPTY = 'empty_response'
export const ESCALATION_REASON_TRUNCATED = 'truncated_response'
export const ESCALATION_REASON_STICKY = 'sticky'

const MAX_SESSIONS = 200

export const DEFAULT_SMART_ESCALATION = {
  enabled: false,
  pairs: [],
  escalateOnMalformedToolCall: true,
  escalateOnToolLoopCount: 2,
  stickTurns: 2,
  maxEscalationsPerSession: 5,
}

/**
 * @typedef {Object} EscalationPair
 * @property {string} from
 * @property {string} to
 */

/**
 * @typedef {Object} EscalationState
 * @property {number} escalations
 * @property {number} stickRemaining
 * @property {string | null} pendingSignal
 * @property {string} lastToolSignature
 * @property {number} toolLoopCount
 * @property {number} totalToolCalls
 * @property {string} historySignature
 * @property {number} historyCount
 * @property {EscalationPair | null} activePair
 * @property {number} turns
 * @property {boolean} escalatedThisTurn
 * @property {number} lastSeenAt
 */

/** @type {Map<string, EscalationState>} */
const sessions = new Map()

const stats = {
  escalationsTriggered: 0,
  escalationReasons: /** @type {Record<string, number>} */ ({}),
  escalationBlocked: /** @type {Record<string, number>} */ ({}),
  stickyTurnsGranted: 0,
  flagshipTurns: 0,
  baseTurns: 0,
}

function bump(map, key) {
  const name = String(key || 'unknown')
  map[name] = (map[name] || 0) + 1
}

function positiveOr(value, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return fallback
  return Math.floor(n)
}

/**
 * Normalise the YAML/UI shape into a flat policy object. Unknown fields are
 * dropped so a typo cannot silently change routing.
 * @param {any} raw
 */
export function normalizeSmartEscalationConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const pairs = (Array.isArray(src.pairs) ? src.pairs : [])
    .map((pair) => {
      if (!pair || typeof pair !== 'object') return null
      const from = typeof pair.from === 'string' ? pair.from.trim() : ''
      const to = typeof pair.to === 'string' ? pair.to.trim() : ''
      return from && to ? { from, to } : null
    })
    .filter(Boolean)
  return {
    enabled: src.enabled === true,
    pairs,
    escalateOnMalformedToolCall: src.escalateOnMalformedToolCall !== false,
    escalateOnToolLoopCount: positiveOr(src.escalateOnToolLoopCount, DEFAULT_SMART_ESCALATION.escalateOnToolLoopCount),
    stickTurns: positiveOr(src.stickTurns, DEFAULT_SMART_ESCALATION.stickTurns),
    maxEscalationsPerSession: positiveOr(src.maxEscalationsPerSession, DEFAULT_SMART_ESCALATION.maxEscalationsPerSession),
  }
}

function globToRegExp(pattern) {
  const source = String(pattern)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp('^' + source + '$', 'i')
}

/**
 * Match a requested model against the configured fast -> flagship pairs.
 * Exact ids win over glob patterns, which win over case-insensitive substrings.
 * @param {EscalationPair[]} pairs
 * @param {string} model
 * @returns {EscalationPair | null}
 */
export function matchEscalationPair(pairs, model) {
  const wanted = String(model || '').trim()
  if (!wanted) return null
  const list = Array.isArray(pairs) ? pairs : []
  const lower = wanted.toLowerCase()

  for (const pair of list) {
    if (!pair || typeof pair.from !== 'string' || !pair.to) continue
    if (pair.from.trim().toLowerCase() === lower) return { from: pair.from.trim(), to: String(pair.to) }
  }
  for (const pair of list) {
    if (!pair || typeof pair.from !== 'string' || !pair.to) continue
    const from = pair.from.trim()
    if (from && /[?*]/.test(from) && globToRegExp(from).test(wanted)) {
      return { from, to: String(pair.to) }
    }
  }
  for (const pair of list) {
    if (!pair || typeof pair.from !== 'string' || !pair.to) continue
    const from = pair.from.trim().toLowerCase()
    if (!from) continue
    if (lower.includes(from) || from.includes(lower)) return { from: pair.from.trim(), to: String(pair.to) }
  }
  return null
}

/**
 * True when at least one account can serve the flagship model right now.
 * A cooling, quarantined, revoked or exhausted account must not receive an
 * escalation: the whole point is to not turn a stumble into a failed turn.
 *
 * @param {any[]} accounts
 * @param {{ provider?: string, model?: string, nowMs?: number }} [options]
 */
export function isFlagshipAvailable(accounts, options = {}) {
  const provider = String(options.provider || '')
  const model = String(options.model || '')
  const now = Number(options.nowMs) || Date.now()
  const family = modelFamily(provider, model)
  return (Array.isArray(accounts) ? accounts : []).some((account) => {
    if (!account || account.hasToken !== true || account.isRevoked) return false
    if (account.enabled === false || account.poolEnabled === false) return false
    if (!accountCatalogHasModel(account, model)) return false
    if (isQuarantined(account, now)) return false
    if (model && account.cooldownModels && Number(account.cooldownModels[model] || 0) > now) return false
    if (Number(account.cooldownUntil || 0) > now) {
      const families = Array.isArray(account.cooldownFamilies) ? account.cooldownFamilies : null
      if (!families || !families.length || families.includes(family)) return false
    }
    if (account.usagePercent != null && Number(account.usagePercent) >= 100 && account.creditsAvailable !== true) return false
    const quota = account.quota
    if (quota && (!quota.resetAt || Number(quota.resetAt) > now)) {
      if (quota.remaining != null && Number(quota.remaining) <= 0) return false
      if (quota.remainingPercent != null && Number(quota.remainingPercent) <= 0) return false
    }
    return true
  })
}

function pruneSessions() {
  if (sessions.size <= MAX_SESSIONS) return
  const ordered = [...sessions.entries()].sort((a, b) => a[1].lastSeenAt - b[1].lastSeenAt)
  const remove = ordered.slice(0, sessions.size - MAX_SESSIONS)
  for (const [id] of remove) sessions.delete(id)
}

/** @param {string | undefined} sessionId */
function ensureState(sessionId) {
  const id = String(sessionId || '').trim()
  if (!id) return null
  let state = sessions.get(id)
  const now = Date.now()
  if (!state) {
    state = {
      escalations: 0,
      stickRemaining: 0,
      pendingSignal: null,
      lastToolSignature: '',
      toolLoopCount: 0,
      totalToolCalls: 0,
      historySignature: '',
      historyCount: 0,
      activePair: null,
      turns: 0,
      escalatedThisTurn: false,
      lastSeenAt: now,
    }
    sessions.set(id, state)
    pruneSessions()
  } else {
    state.lastSeenAt = now
  }
  return state
}

/**
 * Copy of one session's escalation state (never the live object).
 * @param {string | undefined} sessionId
 */
export function getEscalationState(sessionId) {
  const state = ensureState(sessionId)
  return state ? { ...state, activePair: state.activePair ? { ...state.activePair } : null } : null
}

/**
 * Record an observed turn-level signal. The next request in this session will
 * see it and may start on the flagship.
 * @param {string | undefined} sessionId
 * @param {string} reason
 */
export function recordEscalationSignal(sessionId, reason) {
  const name = String(reason || '').trim()
  if (!name) return false
  const state = ensureState(sessionId)
  if (!state) return false
  state.pendingSignal = String(name).slice(0, 64)
  return true
}

function canonicalJsonValue(value) {
  if (value == null) return 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value !== 'object') return String(value)
  if (Array.isArray(value)) return '[' + value.map(canonicalJsonValue).join(',') + ']'
  const keys = Object.keys(value).sort()
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalJsonValue(value[key])).join(',') + '}'
}

function canonicalJson(value) {
  if (value == null) return ''
  // A tool-call argument is normally a JSON string; keep the top-level string
  // verbatim so it compares equal to the canonical form of an object input.
  if (typeof value === 'string') return value.trim()
  return canonicalJsonValue(value)
}

/**
 * @param {{ name?: string, arguments?: any, args?: any, input?: any }} call
 */
function toolCallSignature(call) {
  if (!call || typeof call !== 'object') return ''
  const name = typeof call.name === 'string' ? call.name.trim() : ''
  const args = call.arguments !== undefined
    ? call.arguments
    : (call.args !== undefined ? call.args : call.input)
  const rendered = canonicalJson(args)
  if (!name && !rendered) return ''
  return name + '\u0000' + rendered
}

/**
 * Remember the tool call that just completed and return the current run of
 * identical calls. Used for the repeated-tool-call escalation trigger.
 * @param {string | undefined} sessionId
 * @param {{ name?: string, arguments?: any, args?: any, input?: any }} call
 */
export function noteToolCall(sessionId, call) {
  const state = ensureState(sessionId)
  const signature = toolCallSignature(call)
  if (!state || !signature) return { count: 0, signature: '' }
  state.totalToolCalls += 1
  if (state.lastToolSignature === signature) state.toolLoopCount += 1
  else {
    state.lastToolSignature = signature
    state.toolLoopCount = 1
  }
  return { count: state.toolLoopCount, signature }
}

function callsOfMessage(message) {
  if (!message || typeof message !== 'object') return []
  const out = []
  if (Array.isArray(message.content)) {
    for (const block of message.content) {
      if (!block || typeof block !== 'object') continue
      if (block.type !== 'tool-call' && block.type !== 'tool_use' && block.type !== 'function_call') continue
      out.push({
        name: block.name || block.toolName || (block.function && block.function.name) || '',
        arguments: block.arguments !== undefined
          ? block.arguments
          : (block.input !== undefined ? block.input : (block.args !== undefined ? block.args : (block.function && block.function.arguments))),
      })
    }
  }
  const rawCalls = message.tool_calls || message.toolCalls
  if (Array.isArray(rawCalls)) {
    for (const call of rawCalls) {
      if (!call || typeof call !== 'object') continue
      const fn = call.function && typeof call.function === 'object' ? call.function : null
      out.push({
        name: (fn && fn.name) || call.name || call.toolName || '',
        arguments: fn ? fn.arguments : (call.arguments !== undefined ? call.arguments : (call.args !== undefined ? call.args : call.input)),
      })
    }
  }
  if (message.function_call && typeof message.function_call === 'object') {
    out.push({ name: message.function_call.name || '', arguments: message.function_call.arguments })
  }
  return out
}

/**
 * Scan the conversation for a run of identical tool calls. This is the
 * stateless half of the tool-loop trigger: it works even when the host does not
 * reuse the same adapter instance for every turn.
 *
 * @param {any[]} messages
 * @param {number} [threshold]
 */
export function detectRepeatedToolCalls(messages, threshold = 2) {
  const limit = Math.max(1, Math.floor(Number(threshold) || 2))
  let last = ''
  let run = 0
  let best = { repeated: false, count: 0, name: '', signature: '' }
  for (const message of (Array.isArray(messages) ? messages : [])) {
    for (const call of callsOfMessage(message)) {
      const signature = toolCallSignature(call)
      if (!signature) continue
      if (signature === last) run += 1
      else {
        last = signature
        run = 1
      }
      if (run > best.count) best = { repeated: run >= limit, count: run, name: String(call.name || ''), signature }
    }
  }
  return best
}

/**
 * Decide whether this request should run on the flagship.
 *
 * The decision is intentionally conservative and happens before any byte is
 * streamed:
 *  - only one step up a configured pair;
 *  - sticky turns keep the flagship without consuming the escalation budget;
 *  - maxEscalationsPerSession, budget exhaustion and flagship availability are
 *    hard guards.
 *
 * @param {object} input
 * @param {string} [input.sessionId]
 * @param {string} [input.model]
 * @param {any} [input.config]
 * @param {number} [input.nowMs]
 * @param {any[] | null} [input.accounts]
 * @param {string} [input.provider]
 * @param {boolean} [input.budgetBlocked]
 * @param {boolean | { repeated?: boolean, count?: number, signature?: string, name?: string }} [input.historyRepeated]
 */
export function decideEscalation({
  sessionId,
  model,
  config,
  nowMs = Date.now(),
  accounts = null,
  provider = '',
  budgetBlocked = false,
  historyRepeated = false,
}) {
  const cfg = normalizeSmartEscalationConfig(config)
  const requested = String(model || '')
  const result = {
    escalate: false,
    from: null,
    to: null,
    model: requested,
    reason: null,
    blocked: null,
    sticky: false,
    turnsRemaining: 0,
    escalations: 0,
  }
  const state = ensureState(sessionId)
  if (!state) {
    result.blocked = 'no_session'
    return result
  }
  result.escalations = state.escalations
  result.turnsRemaining = state.stickRemaining
  if (!cfg.enabled) {
    result.blocked = 'disabled'
    return result
  }

  let pair = matchEscalationPair(cfg.pairs, requested)
  if (!pair && state.activePair && requested && requested === state.activePair.to) {
    pair = { ...state.activePair }
  }
  if (!pair) {
    state.stickRemaining = 0
    state.activePair = null
    result.blocked = 'no_pair'
    return result
  }
  result.from = pair.from
  result.to = pair.to

  const alreadyOnTarget = Boolean(requested && pair.to && requested.toLowerCase() === String(pair.to).toLowerCase())
  if (alreadyOnTarget) {
    state.pendingSignal = null
    state.stickRemaining = 0
    result.blocked = 'already_escalated'
    bump(stats.escalationBlocked, result.blocked)
    return result
  }

  let trigger = null
  const sticky = state.stickRemaining > 0
  if (sticky) {
    trigger = ESCALATION_REASON_STICKY
  } else if (state.pendingSignal) {
    if (state.pendingSignal !== ESCALATION_REASON_MALFORMED || cfg.escalateOnMalformedToolCall) {
      trigger = state.pendingSignal
    }
  }

  let historyTrigger = false
  if (historyRepeated === true) {
    historyTrigger = true
  } else if (historyRepeated && typeof historyRepeated === 'object' && historyRepeated.repeated) {
    const signature = String(historyRepeated.signature || '')
    const count = Number(historyRepeated.count) || 0
    if (signature && state.historySignature === signature && count <= state.historyCount) {
      historyTrigger = false
    } else {
      historyTrigger = true
      state.historySignature = signature
      state.historyCount = count
    }
  }
  if (!trigger && (historyTrigger || (cfg.escalateOnToolLoopCount > 0 && state.toolLoopCount >= cfg.escalateOnToolLoopCount))) {
    trigger = ESCALATION_REASON_TOOL_LOOP
  }

  if (!trigger) {
    result.blocked = 'no_trigger'
    return result
  }

  if (state.escalations >= cfg.maxEscalationsPerSession) {
    state.pendingSignal = null
    state.stickRemaining = 0
    result.blocked = 'max_escalations'
    bump(stats.escalationBlocked, result.blocked)
    return result
  }
  if (budgetBlocked) {
    state.stickRemaining = 0
    result.blocked = 'budget'
    bump(stats.escalationBlocked, result.blocked)
    return result
  }
  if (Array.isArray(accounts) && accounts.length && !isFlagshipAvailable(accounts, { provider, model: pair.to, nowMs })) {
    state.stickRemaining = 0
    result.blocked = 'flagship_unavailable'
    bump(stats.escalationBlocked, result.blocked)
    return result
  }

  const stickyRenewal = trigger === ESCALATION_REASON_STICKY
  state.activePair = { from: pair.from, to: pair.to }
  if (!stickyRenewal) {
    state.escalations += 1
    state.stickRemaining = cfg.stickTurns
    state.pendingSignal = null
    state.toolLoopCount = 0
    stats.escalationsTriggered += 1
    stats.stickyTurnsGranted += cfg.stickTurns
    bump(stats.escalationReasons, trigger)
  }
  state.escalatedThisTurn = true
  result.escalate = true
  result.reason = trigger
  result.sticky = stickyRenewal
  result.model = pair.to
  result.turnsRemaining = state.stickRemaining
  result.escalations = state.escalations
  return result
}

/**
 * Close one request after it delivered (or failed). Sticky turns are counted
 * per request; the budget of escalations is only spent when a new escalation
 * starts, so a long sticky stay is not punished.
 *
 * @param {string | undefined} sessionId
 * @param {{ escalated?: boolean, success?: boolean }} [outcome]
 */
export function settleEscalation(sessionId, outcome = {}) {
  const state = ensureState(sessionId)
  if (!state) return null
  state.turns += 1
  if (outcome.escalated === true) stats.flagshipTurns += 1
  else stats.baseTurns += 1
  if (state.stickRemaining > 0) {
    state.stickRemaining = Math.max(0, state.stickRemaining - 1)
    if (state.stickRemaining === 0) state.activePair = null
  }
  state.escalatedThisTurn = false
  state.lastSeenAt = Date.now()
  return {
    turns: state.turns,
    stickRemaining: state.stickRemaining,
    escalations: state.escalations,
  }
}

/**
 * Snapshot for /status and /metrics.
 */
export function getEscalationMetrics() {
  return {
    escalationsTriggered: stats.escalationsTriggered,
    escalationReasons: { ...stats.escalationReasons },
    escalationBlocked: { ...stats.escalationBlocked },
    stickyTurnsGranted: stats.stickyTurnsGranted,
    flagshipTurns: stats.flagshipTurns,
    baseTurns: stats.baseTurns,
    savedFlagshipTurns: stats.baseTurns,
    activeSessions: sessions.size,
  }
}

/** Reset all per-session state and counters (tests and full disposal). */
export function clearEscalationState() {
  sessions.clear()
  stats.escalationsTriggered = 0
  stats.escalationReasons = {}
  stats.escalationBlocked = {}
  stats.stickyTurnsGranted = 0
  stats.flagshipTurns = 0
  stats.baseTurns = 0
}

function toolNameSet(tools) {
  const names = new Set()
  for (const tool of (Array.isArray(tools) ? tools : [])) {
    const name = typeof tool === 'string' ? tool : (tool && (tool.name || (tool.function && tool.function.name)))
    if (name) names.add(String(name).toLowerCase())
  }
  return names
}

function isTruncatedFinish(reason) {
  if (reason == null) return false
  if (typeof reason === 'string') return /length|max.?tokens|max_output/i.test(reason)
  if (typeof reason !== 'object') return false
  if (reason.kind === 'length' || reason.kind === 'max_tokens' || reason.kind === 'max_output_tokens') return true
  return /length|max.?tokens|max_output/i.test(String(reason.kind || reason.message || ''))
}

/**
 * Observe one streamed turn. The observer never changes the active model: it
 * buffers what the turn produced and records signals that the *next* request
 * can act on. That is what keeps escalation from duplicating text mid-stream.
 *
 * @param {{ sessionId?: string, config?: any, tools?: any[], record?: boolean }} input
 */
export function createTurnObserver({ sessionId, config, tools = [], record = true } = {}) {
  const cfg = normalizeSmartEscalationConfig(config)
  const names = toolNameSet(tools)
  /** @type {Map<string, { name: string, args: string }>} */
  const calls = new Map()
  let meaningful = false
  let sawFinish = false
  let finishReason = null
  let finished = false

  function observe(chunk) {
    if (!chunk || typeof chunk !== 'object') return
    if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'delta') {
      if (typeof chunk.text === 'string' && chunk.text.length > 0) meaningful = true
      return
    }
    if (chunk.type === 'tool-call-delta') {
      meaningful = true
      const key = String(chunk.id || (chunk.index != null ? 'i' + chunk.index : 'unknown'))
      let entry = calls.get(key)
      if (!entry) {
        entry = { name: '', args: '' }
        calls.set(key, entry)
      }
      if (!entry.name && typeof chunk.name === 'string' && chunk.name) entry.name = chunk.name
      const delta = chunk.argumentsDelta !== undefined
        ? chunk.argumentsDelta
        : (chunk.arguments !== undefined ? chunk.arguments : chunk.partial_json)
      if (typeof delta === 'string' && delta) entry.args += delta
      else if (delta != null && typeof delta === 'object') entry.args += canonicalJson(delta)
      return
    }
    if (chunk.type === 'block-start' && chunk.blockType === 'tool-call') {
      const key = String(chunk.index != null ? 'i' + chunk.index : 'unknown')
      if (!calls.has(key)) calls.set(key, { name: '', args: '' })
      return
    }
    if (chunk.type === 'finish') {
      sawFinish = true
      finishReason = chunk.reason
    }
  }

  function finish(outcome = {}) {
    if (finished) return null
    finished = true
    const malformedReasons = []
    let repeatedCount = 0
    for (const entry of calls.values()) {
      if (entry.name && names.size && !names.has(entry.name.toLowerCase())) {
        malformedReasons.push('unknown_tool:' + entry.name)
      }
      if (!entry.name && entry.args) malformedReasons.push('missing_tool_name')
      if (entry.args) {
        try {
          JSON.parse(entry.args)
        } catch (err) {
          malformedReasons.push('invalid_arguments:' + (entry.name || 'unknown'))
          ignoreError('smart-escalation.js: malformed tool arguments observed', err)
        }
      }
      const noted = record ? noteToolCall(sessionId, { name: entry.name, arguments: entry.args }) : { count: 0 }
      if (noted.count > repeatedCount) repeatedCount = noted.count
    }
    const finishError = Boolean(finishReason && (
      finishReason === 'error' ||
      (typeof finishReason === 'object' && (finishReason.kind === 'error' || finishReason.failure))
    ))
    const error = outcome.error === true || finishError
    const errorCode = String(outcome.errorCode || '')
    // Auth/quota failures belong to the account and must not teach the router
    // that the economical model is weak. A truncated/empty stream does.
    const accountFault = /AUTH|QUOTA|TOKEN|RATE_LIMIT|UNAUTHORIZED|FORBIDDEN|\b401\b|\b402\b|\b403\b|\b429\b/i.test(errorCode)
    const streamFailure = /INCOMPLETE|EMPTY_RESPONSE|terminated unexpectedly|stream finished with error/i.test(errorCode)
    const truncated = isTruncatedFinish(finishReason) || (!sawFinish && !meaningful && (!error || /INCOMPLETE|terminated unexpectedly/i.test(errorCode)))
    const empty = !meaningful && !malformedReasons.length && !truncated
      && ((sawFinish && !error) || /EMPTY_RESPONSE/i.test(errorCode))
    if (record && cfg.enabled && sessionId && !accountFault) {
      if (malformedReasons.length && cfg.escalateOnMalformedToolCall) {
        recordEscalationSignal(sessionId, ESCALATION_REASON_MALFORMED)
      }
      if (truncated || (streamFailure && !/EMPTY_RESPONSE/i.test(errorCode))) {
        recordEscalationSignal(sessionId, ESCALATION_REASON_TRUNCATED)
      }
      if (empty) recordEscalationSignal(sessionId, ESCALATION_REASON_EMPTY)
    }
    return {
      meaningful,
      malformed: malformedReasons.length > 0,
      malformedReasons,
      truncated,
      empty,
      repeatedCount,
      finishReason,
    }
  }

  return { observe, finish }
}
