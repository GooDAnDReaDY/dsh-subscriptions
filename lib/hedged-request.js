// #1263: Hedged Requests. When the primary account has not produced a first
// meaningful chunk within hedgeAfterMs, start one duplicate attempt on a second
// healthy account, yield the first winner and abort the loser with 'hedge_lost'.
// A hedge-lost cancellation is not an account failure: it never enters the
// cooldown/quarantine paths.
import { ignoreError } from './catch-log.js'
import { isQuarantined } from './quarantine.js'
import { accountCatalogHasModel } from './routing-reliability.js'
import { getAccountRemainingPercent, modelFamily } from './rotate.js'

export const HEDGE_LOST = 'hedge_lost'

export const DEFAULT_HEDGING = {
  enabled: false,
  onlyInSpeedMode: true,
  hedgeAfterMs: 4000,
  maxHedgesPerRequest: 1,
  maxBudgetPctUsed: 80,
  skipIfContextTokensOver: 32000,
}

/** @type {{ hedgesTriggered: number, hedgesWonBySecondary: number, savedTtftMs: number, skipped: Record<string, number> }} */
const metrics = {
  hedgesTriggered: 0,
  hedgesWonBySecondary: 0,
  savedTtftMs: 0,
  skipped: {},
}

function nonNegative(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

/**
 * Normalise the YAML/UI shape. Unknown fields are dropped; every numeric knob
 * keeps a documented default so a typo cannot silently disable a guard.
 * @param {any} raw
 */
export function normalizeHedgingConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const budget = Number(src.maxBudgetPctUsed)
  return {
    enabled: src.enabled === true,
    onlyInSpeedMode: src.onlyInSpeedMode !== false,
    hedgeAfterMs: nonNegative(src.hedgeAfterMs, DEFAULT_HEDGING.hedgeAfterMs),
    maxHedgesPerRequest: Math.floor(nonNegative(src.maxHedgesPerRequest, DEFAULT_HEDGING.maxHedgesPerRequest)),
    maxBudgetPctUsed: Number.isFinite(budget) && budget > 0
      ? Math.min(100, budget)
      : DEFAULT_HEDGING.maxBudgetPctUsed,
    skipIfContextTokensOver: nonNegative(src.skipIfContextTokensOver, DEFAULT_HEDGING.skipIfContextTokensOver),
  }
}

/**
 * True for the abort reason used on the losing branch. Accepts the raw reason
 * string, an AbortError carrying the reason in `cause`, and wrapped errors.
 * @param {any} err
 */
export function isHedgeLostError(err) {
  if (err == null) return false
  if (typeof err === 'string') return err === HEDGE_LOST || err.includes(HEDGE_LOST)
  if (typeof err !== 'object') return false
  if (err.code === HEDGE_LOST) return true
  if (err.reason === HEDGE_LOST) return true
  if (err.cause === HEDGE_LOST) return true
  if (typeof err.message === 'string' && err.message.includes(HEDGE_LOST)) return true
  return false
}

/**
 * A chunk that proves the model started answering. Structural chunks and
 * `usage` are deliberately not meaningful: a block-start alone must not lose
 * the hedge race.
 * @param {any} chunk
 */
export function isMeaningfulChunk(chunk) {
  if (typeof chunk === 'string') return chunk.length > 0
  if (!chunk || typeof chunk !== 'object') return false
  if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'delta') {
    return typeof chunk.text === 'string' && chunk.text.length > 0
  }
  if (chunk.type === 'tool-call-delta') return true
  if (typeof chunk.text === 'string' && chunk.text.length > 0) return true
  if (typeof chunk.content === 'string' && chunk.content.length > 0) return true
  return false
}

function refOf(account) {
  return String((account && (account.ref || account.id)) || '')
}

function isTerminalChunk(chunk) {
  return Boolean(chunk && typeof chunk === 'object' && chunk.type === 'finish')
}

function coolingFor(account, model, provider, now) {
  if (!account || !model) return false
  if (account.cooldownModels && Number(account.cooldownModels[model] || 0) > now) return true
  if (Number(account.cooldownUntil || 0) > now) {
    const families = Array.isArray(account.cooldownFamilies) ? account.cooldownFamilies : null
    const family = modelFamily(provider, model)
    return !families || !families.length || families.includes(family)
  }
  return false
}

function usableForHedge(account, model, provider, now, options = {}) {
  if (!account) return false
  if (account.hasToken !== true || account.isRevoked) return false
  if (account.enabled === false || account.poolEnabled === false) return false
  if (!accountCatalogHasModel(account, model)) return false
  if (Array.isArray(account.poolModels) && account.poolModels.length && model) {
    const wanted = String(model).toLowerCase()
    const allowed = account.poolModels.some((id) => String(id).trim().toLowerCase() === wanted)
    if (!allowed) return false
  }
  if (account.vipOnly && !options.vip) return false
  if (options.tag && Array.isArray(account.tags) && !account.tags.includes(options.tag)) return false
  if (isQuarantined(account, now)) return false
  if (coolingFor(account, model, provider, now)) return false
  const quota = account.quota
  if (quota && (!quota.resetAt || Number(quota.resetAt) > now)) {
    if (quota.remaining != null && Number(quota.remaining) <= 0) return false
    if (quota.remainingPercent != null && Number(quota.remainingPercent) <= 0) return false
  }
  if (account.usagePercent != null && Number(account.usagePercent) >= 100 && account.creditsAvailable !== true) return false
  return true
}

/** @returns {any[]} healthy, distinct accounts in no particular order */
function healthyAccounts(accounts, options) {
  const now = Number(options.nowMs) || Date.now()
  const model = String(options.model || '')
  const provider = String(options.provider || '')
  const seen = new Set()
  const out = []
  for (const account of (Array.isArray(accounts) ? accounts : [])) {
    const ref = refOf(account)
    if (!ref || seen.has(ref)) continue
    if (!usableForHedge(account, model, provider, now, options)) continue
    seen.add(ref)
    out.push(account)
  }
  return out
}

/**
 * Pick the healthiest distinct account that can serve the hedge.
 * @param {any[]} accounts
 * @param {{ primaryRef?: string, excludedRefs?: Iterable<string>, model?: string, provider?: string, nowMs?: number, tag?: string, vip?: boolean }} [options]
 */
export function selectHedgeCandidate(accounts, options = {}) {
  const primaryRef = String(options.primaryRef || '')
  const excluded = new Set()
  for (const ref of (options.excludedRefs || [])) excluded.add(String(ref))
  const candidates = healthyAccounts(accounts, options).filter((account) => {
    const ref = refOf(account)
    return ref !== primaryRef && !excluded.has(ref)
  })
  candidates.sort((a, b) => {
    const aRem = getAccountRemainingPercent(a)
    const bRem = getAccountRemainingPercent(b)
    if (aRem != null && bRem != null && aRem !== bRem) return bRem - aRem
    if (aRem == null && bRem != null) return 1
    if (aRem != null && bRem == null) return -1
    const health = Number(b.healthScore ?? 100) - Number(a.healthScore ?? 100)
    if (health) return health
    return refOf(a).localeCompare(refOf(b))
  })
  return candidates[0] || null
}

export function recordHedgeSkipped(reason) {
  const key = String(reason || 'unknown')
  metrics.skipped[key] = (metrics.skipped[key] || 0) + 1
}

/**
 * Safety gate. Hedging is opt-in and only allowed when every quota guard
 * passes; otherwise the caller records the reason and uses the existing
 * single-account path unchanged.
 *
 * @param {object} input
 * @param {any} [input.config]
 * @param {any[]} [input.accounts]
 * @param {string} [input.primaryRef]
 * @param {Iterable<string>} [input.excludedRefs]
 * @param {string} [input.model]
 * @param {string} [input.provider]
 * @param {number} [input.nowMs]
 * @param {boolean} [input.speedMode]
 * @param {number} [input.contextTokens]
 * @param {number} [input.budgetPctUsed]
 * @param {boolean} [input.background]
 * @param {number} [input.hedgesUsed]
 * @param {string} [input.tag]
 * @param {boolean} [input.vip]
 */
export function hedgingGate({
  config,
  accounts = [],
  primaryRef = '',
  excludedRefs = [],
  model = '',
  provider = '',
  nowMs = Date.now(),
  speedMode = false,
  contextTokens = 0,
  budgetPctUsed = 0,
  background = false,
  hedgesUsed = 0,
  tag = '',
  vip = false,
} = {}) {
  const cfg = normalizeHedgingConfig(config)
  const skip = (reason) => {
    recordHedgeSkipped(reason)
    return { allowed: false, reason, candidate: null }
  }
  if (!cfg.enabled) return skip('disabled')
  if (background) return skip('background_lane')
  if (cfg.onlyInSpeedMode && !speedMode) return skip('not_speed_mode')
  if (cfg.maxHedgesPerRequest <= 0 || Number(hedgesUsed) >= cfg.maxHedgesPerRequest) return skip('max_hedges')
  const context = Math.max(0, Number(contextTokens) || 0)
  if (cfg.skipIfContextTokensOver > 0 && context > cfg.skipIfContextTokensOver) return skip('context_too_large')
  const budget = Math.max(0, Number(budgetPctUsed) || 0)
  if (cfg.maxBudgetPctUsed > 0 && budget > cfg.maxBudgetPctUsed) return skip('budget_capped')

  const healthy = healthyAccounts(accounts, { model, provider, nowMs, tag, vip })
  if (healthy.length < 2) return skip('insufficient_accounts')
  let maxUsage = 0
  for (const account of healthy) {
    if (account.usagePercent != null) maxUsage = Math.max(maxUsage, Number(account.usagePercent) || 0)
  }
  if (cfg.maxBudgetPctUsed > 0 && maxUsage > cfg.maxBudgetPctUsed) return skip('budget_capped')
  const candidate = selectHedgeCandidate(healthy, { primaryRef, excludedRefs, model, provider, nowMs, tag, vip })
  if (!candidate) return skip('insufficient_accounts')
  return { allowed: true, reason: null, candidate }
}

function callerAbortError(signal) {
  const reason = signal && signal.reason
  if (reason instanceof Error) return reason
  const message = reason != null ? `${reason}` : 'aborted by caller'
  return Object.assign(new Error(message), { name: 'AbortError', code: 'ABORT_ERR' })
}

function createBranch(attempt, controller) {
  return {
    it: attempt(controller.signal)[Symbol.asyncIterator](),
    done: false,
    closed: false,
  }
}

function takeNext(branch) {
  if (!branch || branch.done) return null
  return branch.it.next().then(
    (result) => {
      if (result.done) {
        branch.done = true
        return { kind: 'done', branch }
      }
      return { kind: 'chunk', branch, value: result.value }
    },
    (error) => {
      branch.done = true
      return { kind: 'error', branch, error }
    },
  )
}

function closeBranch(branch) {
  if (!branch || branch.closed) return
  branch.closed = true
  try {
    if (typeof branch.it.return === 'function') {
      const pending = branch.it.return()
      if (pending && typeof pending.then === 'function') {
        pending.catch((err) => ignoreError('hedged-request.js: loser cleanup failed', err))
      }
    }
  } catch (err) {
    ignoreError('hedged-request.js: loser cleanup failed', err)
  }
}

/**
 * Race two attempts. The first branch to yield a meaningful chunk wins; the
 * other AbortController is aborted with the `hedge_lost` reason and its
 * iterator is closed. Chunks that arrive before the first meaningful chunk are
 * buffered, so no structural byte reaches the client while the race is open.
 *
 * @param {object} options
 * @param {(signal: AbortSignal) => AsyncIterable<any>} [options.primary]
 * @param {(signal: AbortSignal) => AsyncIterable<any>} [options.secondary]
 * @param {number} [options.hedgeAfterMs]
 * @param {AbortSignal} [options.signal]
 * @param {(chunk: any) => boolean} [options.isMeaningful]
 * @param {Record<string, any>} [options.state]
 * @param {() => number} [options.nowMs]
 * @param {Function} [options.setTimeoutImpl]
 * @param {Function} [options.clearTimeoutImpl]
 * @param {number} [options.primaryBaselineTtftMs]
 * @param {(info: object) => void} [options.onHedge]
 * @param {() => void} [options.onSecondaryReleased]
 */
export async function* hedgeRace({
  primary,
  secondary,
  hedgeAfterMs = DEFAULT_HEDGING.hedgeAfterMs,
  signal,
  isMeaningful = isMeaningfulChunk,
  state = {},
  nowMs = () => Date.now(),
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  primaryBaselineTtftMs = 0,
  onHedge,
  onSecondaryReleased,
} = {}) {
  if (typeof primary !== 'function' || typeof secondary !== 'function') {
    throw new TypeError('hedgeRace requires primary and secondary attempt functions')
  }
  if (signal && signal.aborted) throw callerAbortError(signal)

  const startedAt = nowMs()
  const primaryController = new AbortController()
  const secondaryController = new AbortController()
  state.hedgeTriggered = false
  state.secondaryStarted = false
  state.winner = null
  state.primaryError = null
  state.secondaryError = null
  state.primaryTtftMs = null
  state.secondaryTtftMs = null
  state.savedTtftMs = 0
  const primaryBranch = createBranch(primary, primaryController)
  /** @type {ReturnType<typeof createBranch> | null} */
  let secondaryBranch = null
  let timerFired = false
  let timer = null
  let callerAborted = false
  let secondaryReleased = false
  let winner = null
  let primaryEnded = false
  let secondaryEnded = false
  let primaryError = null
  let secondaryError = null
  let primaryMeaningfulAtMs = null
  let secondaryMeaningfulAtMs = null
  const primaryBuffer = []
  const secondaryBuffer = []
  let pendingPrimary = takeNext(primaryBranch)
  let pendingSecondary = null

  const releaseSecondary = () => {
    if (secondaryReleased) return
    secondaryReleased = true
    if (typeof onSecondaryReleased === 'function') {
      try { onSecondaryReleased() } catch (err) { ignoreError('hedged-request.js: secondary release callback failed', err) }
    }
  }

  const abortSecondary = () => {
    try { secondaryController.abort(HEDGE_LOST) } catch (err) { ignoreError('hedged-request.js: abort secondary failed', err) }
  }

  const startSecondary = () => {
    if (secondaryBranch || secondaryError) return
    try {
      secondaryBranch = createBranch(secondary, secondaryController)
    } catch (err) {
      secondaryError = err
      secondaryEnded = true
      return
    }
    pendingSecondary = takeNext(secondaryBranch)
    state.hedgeTriggered = true
    state.secondaryStarted = true
    state.primaryWaitMs = Math.max(0, nowMs() - startedAt)
    metrics.hedgesTriggered += 1
    if (typeof onHedge === 'function') {
      try {
        onHedge({ hedgeAfterMs, primaryWaitMs: state.primaryWaitMs })
      } catch (err) {
        ignoreError('hedged-request.js: hedge callback failed', err)
      }
    }
  }

  const timerPromise = new Promise((resolve) => {
    timer = setTimeoutImpl(() => {
      if (timerFired) return
      timerFired = true
      resolve({ kind: 'hedge' })
    }, Math.max(0, Number(hedgeAfterMs) || 0))
    if (timer && typeof timer.unref === 'function') timer.unref()
  })

  const onCallerAbort = () => {
    callerAborted = true
    try { primaryController.abort(signal.reason) } catch (err) { ignoreError('hedged-request.js: caller abort primary failed', err) }
    try { secondaryController.abort(signal.reason) } catch (err) { ignoreError('hedged-request.js: caller abort secondary failed', err) }
  }
  if (signal) {
    if (typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onCallerAbort, { once: true })
    }
  }

  try {
    while (!winner) {
      if (callerAborted) throw callerAbortError(signal)
      const races = []
      if (pendingPrimary) races.push(pendingPrimary)
      if (pendingSecondary) races.push(pendingSecondary)
      if (!timerFired && !secondaryBranch) races.push(timerPromise)
      if (!races.length) {
        if (primaryError) throw primaryError
        if (!primaryEnded && secondaryError) throw secondaryError
        winner = 'primary'
        break
      }
      const event = await Promise.race(races)
      if (callerAborted) throw callerAbortError(signal)
      if (event.kind === 'hedge') {
        startSecondary()
        continue
      }

      const branch = event.branch
      const isPrimary = branch === primaryBranch
      if (event.kind === 'chunk') {
        const chunk = event.value
        if (isMeaningful(chunk)) {
          if (isPrimary) {
            winner = 'primary'
            primaryMeaningfulAtMs = nowMs()
            primaryBuffer.push(chunk)
            pendingPrimary = null
          } else {
            winner = 'secondary'
            secondaryMeaningfulAtMs = nowMs()
            secondaryBuffer.push(chunk)
            pendingSecondary = null
          }
          break
        }
        if (isTerminalChunk(chunk)) {
          if (isPrimary) {
            primaryEnded = true
            pendingPrimary = null
            primaryBuffer.push(chunk)
            if (!secondaryBranch) {
              winner = 'primary'
              break
            }
            if (secondaryEnded) {
              winner = 'primary'
              break
            }
          } else {
            secondaryEnded = true
            pendingSecondary = null
            if (primaryEnded) {
              winner = 'primary'
              break
            }
          }
          continue
        }
        if (isPrimary) {
          primaryBuffer.push(chunk)
          pendingPrimary = takeNext(primaryBranch)
        } else {
          secondaryBuffer.push(chunk)
          pendingSecondary = takeNext(secondaryBranch)
        }
        continue
      }

      if (event.kind === 'done') {
        if (isPrimary) {
          primaryEnded = true
          pendingPrimary = null
          if (!secondaryBranch) {
            winner = 'primary'
            break
          }
          if (secondaryEnded) {
            winner = 'primary'
            break
          }
        } else {
          secondaryEnded = true
          pendingSecondary = null
          if (primaryEnded) {
            winner = 'primary'
            break
          }
        }
        continue
      }

      // error
      if (isPrimary) {
        primaryError = event.error
        primaryEnded = true
        pendingPrimary = null
        if (!secondaryBranch) throw primaryError
        if (secondaryEnded) throw primaryError
      } else {
        secondaryError = event.error
        secondaryEnded = true
        pendingSecondary = null
        if (primaryEnded) {
          if (primaryError) throw primaryError
          winner = 'primary'
          break
        }
      }
    }

    if (timer) clearTimeoutImpl(timer)
    timer = null
    state.winner = winner
    state.primaryError = primaryError
    state.secondaryError = secondaryError
    state.primaryTtftMs = primaryMeaningfulAtMs != null ? Math.max(0, primaryMeaningfulAtMs - startedAt) : null
    state.secondaryTtftMs = secondaryMeaningfulAtMs != null ? Math.max(0, secondaryMeaningfulAtMs - startedAt) : null

    if (winner === 'primary') {
      if (secondaryBranch) {
        abortSecondary()
        closeBranch(secondaryBranch)
        releaseSecondary()
      } else {
        releaseSecondary()
      }
      for (const chunk of primaryBuffer) yield chunk
      while (pendingPrimary || !primaryEnded) {
        const next = pendingPrimary || takeNext(primaryBranch)
        pendingPrimary = null
        if (!next) break
        const event = await next
        if (event.kind === 'chunk') {
          if (isTerminalChunk(event.value)) primaryEnded = true
          yield event.value
        } else if (event.kind === 'done') {
          primaryEnded = true
        } else {
          throw event.error
        }
      }
      return
    }

    // Secondary wins: abort and release the stalled primary, then stream the
    // winning branch. The saved-TTFT estimate is conservative: it only counts
    // against a caller-provided baseline (for example the primary's p90 TTFT).
    try { primaryController.abort(HEDGE_LOST) } catch (err) { ignoreError('hedged-request.js: abort primary failed', err) }
    closeBranch(primaryBranch)
    const baseline = Math.max(0, Number(primaryBaselineTtftMs) || 0)
    const winnerTtft = state.secondaryTtftMs != null ? state.secondaryTtftMs : Math.max(0, nowMs() - startedAt)
    state.savedTtftMs = baseline > winnerTtft ? Math.round(baseline - winnerTtft) : 0
    metrics.hedgesWonBySecondary += 1
    metrics.savedTtftMs += state.savedTtftMs
    for (const chunk of secondaryBuffer) yield chunk
    while (pendingSecondary || !secondaryEnded) {
      const next = pendingSecondary || takeNext(secondaryBranch)
      pendingSecondary = null
      if (!next) break
      const event = await next
      if (event.kind === 'chunk') {
        if (isTerminalChunk(event.value)) secondaryEnded = true
        yield event.value
      } else if (event.kind === 'done') {
        secondaryEnded = true
      } else {
        throw event.error
      }
    }
  } finally {
    if (timer) clearTimeoutImpl(timer)
    timer = null
    // Keep the outcome observable even when the generator is thrown into:
    // stream-rotate reads the winner and the failed branch from here.
    state.winner = winner
    state.primaryError = primaryError
    state.secondaryError = secondaryError
    if (signal && typeof signal.removeEventListener === 'function') {
      signal.removeEventListener('abort', onCallerAbort)
    }
    try { primaryController.abort(HEDGE_LOST) } catch (err) { ignoreError('hedged-request.js: primary cleanup abort failed', err) }
    closeBranch(primaryBranch)
    if (secondaryBranch) {
      abortSecondary()
      closeBranch(secondaryBranch)
      releaseSecondary()
    } else {
      releaseSecondary()
    }
  }
}

/** Snapshot for /status and /metrics. */
export function getHedgingMetrics() {
  return {
    hedgesTriggered: metrics.hedgesTriggered,
    hedgesWonBySecondary: metrics.hedgesWonBySecondary,
    savedTtftMs: metrics.savedTtftMs,
    skipped: { ...metrics.skipped },
  }
}

/** Reset counters (tests and full disposal). */
export function resetHedgingMetrics() {
  metrics.hedgesTriggered = 0
  metrics.hedgesWonBySecondary = 0
  metrics.savedTtftMs = 0
  metrics.skipped = {}
}
