import { calculateEquivalentCost } from './pricing.js'

/**
 * #1193: deterministic token/cost budgets per provider. The check runs before
 * an upstream call and returns the first exceeded limit; the caller turns it
 * into a non-retryable BUDGET_EXCEEDED error.
 */

function utcDayStart(nowMs) {
  const d = new Date(nowMs)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
}

function tokensOf(entry) {
  return Number(entry && (entry.inputTokens || (entry.tokens && entry.tokens.prompt)) || 0)
    + Number(entry && (entry.outputTokens || (entry.tokens && entry.tokens.completion)) || 0)
    + Number(entry && (entry.cacheReadTokens || (entry.tokens && entry.tokens.cacheRead)) || 0)
}

function costOf(entry) {
  return calculateEquivalentCost(
    Number(entry && (entry.inputTokens || (entry.tokens && entry.tokens.prompt)) || 0),
    Number(entry && (entry.outputTokens || (entry.tokens && entry.tokens.completion)) || 0),
    Number(entry && (entry.cacheReadTokens || (entry.tokens && entry.tokens.cacheRead)) || 0),
    entry && entry.model || 'default',
  )
}

function budgetSpec(budgets, provider) {
  return budgets && typeof budgets === 'object' && (budgets[provider] || budgets['*'])
}

function usageTotals({ entries, provider, sessionId, nowMs }) {
  const dayStart = utcDayStart(nowMs)
  let dailyTokens = 0
  let dailyCost = 0
  let sessionTokens = 0
  let sessionCost = 0
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || entry.provider !== provider) continue
    const day = Number(entry.ts) >= dayStart
    const session = Boolean(sessionId) && entry.sessionId === sessionId
    if (!day && !session) continue
    const tokens = tokensOf(entry)
    const cost = costOf(entry)
    if (day) { dailyTokens += tokens; dailyCost += cost }
    if (session) { sessionTokens += tokens; sessionCost += cost }
  }
  return { dailyTokens, dailyCost, sessionTokens, sessionCost }
}

function budgetLimits(spec, used) {
  return [
    ['dailyTokens', spec.dailyTokens, used.dailyTokens],
    ['dailyCost', spec.dailyCost, used.dailyCost],
    ['sessionTokens', spec.sessionTokens, used.sessionTokens],
    ['sessionCost', spec.sessionCost, used.sessionCost],
  ]
}

/**
 * @param {object} input
 * @param {object[]} input.entries
 * @param {string} input.provider
 * @param {string} [input.sessionId]
 * @param {object} [input.budgets]
 * @param {number} [input.nowMs]
 * @returns {object|null} null when there is no limit or none is exceeded
 */
export function checkBudget({ entries = [], provider = '', sessionId = '', budgets = {}, nowMs = Date.now() } = {}) {
  const spec = budgetSpec(budgets, provider)
  if (!spec || typeof spec !== 'object') return null
  const used = usageTotals({ entries, provider, sessionId, nowMs })
  for (const [scope, rawLimit, current] of budgetLimits(spec, used)) {
    const limit = Number(rawLimit)
    if (!Number.isFinite(limit) || limit <= 0) continue
    if (current >= limit) {
      return {
        exceeded: true,
        provider,
        scope,
        limit,
        used: Math.round(current * 100) / 100,
        sessionId: sessionId || null,
      }
    }
  }
  return null
}

/**
 * #1263: the fraction of the closest budget limit already consumed. Used by
 * the hedging gate, which must stay below maxBudgetPctUsed before it duplicates
 * a request. Returns 0 when no limit is configured.
 *
 * @param {object} input
 * @param {object[]} input.entries
 * @param {string} input.provider
 * @param {string} [input.sessionId]
 * @param {object} [input.budgets]
 * @param {number} [input.nowMs]
 * @returns {number} 0..100
 */
export function budgetUsagePercent({ entries = [], provider = '', sessionId = '', budgets = {}, nowMs = Date.now() } = {}) {
  const spec = budgetSpec(budgets, provider)
  if (!spec || typeof spec !== 'object') return 0
  const used = usageTotals({ entries, provider, sessionId, nowMs })
  let percent = 0
  for (const [, rawLimit, current] of budgetLimits(spec, used)) {
    const limit = Number(rawLimit)
    if (!Number.isFinite(limit) || limit <= 0) continue
    percent = Math.max(percent, (current / limit) * 100)
  }
  return Math.min(100, Math.round(percent * 100) / 100)
}

const BUDGET_KEYS = ['dailyTokens', 'dailyCost', 'sessionTokens', 'sessionCost']

/** Validate budget values at config load, where a typo can still name its field. */
export function validateBudgets(budgets) {
  if (budgets == null) return {}
  if (typeof budgets !== 'object' || Array.isArray(budgets)) {
    throw new Error('budgets must be an object of provider -> limits')
  }
  const out = {}
  for (const [provider, spec] of Object.entries(budgets)) {
    if (!String(provider).trim()) throw new Error('budgets provider id must not be empty')
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      throw new Error('budgets[' + provider + '] must be an object of limits')
    }
    for (const key of Object.keys(spec)) {
      if (!BUDGET_KEYS.includes(key)) {
        throw new Error('budgets[' + provider + '][' + key + '] is not a known limit; use ' + BUDGET_KEYS.join(', '))
      }
    }
    out[provider] = {}
    for (const key of BUDGET_KEYS) {
      const value = spec[key] === undefined ? 0 : spec[key]
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw new Error('budgets[' + provider + '][' + key + '] must be a non-negative number')
      }
      out[provider][key] = value
    }
  }
  return out
}

export function budgetError(violation) {
  const err = new Error('budget exceeded for ' + violation.provider + ' (' + violation.scope + ': ' + violation.used + '/' + violation.limit + ')')
  return Object.assign(err, {
    code: 'BUDGET_EXCEEDED',
    status: 402,
    budget: violation,
    hint: 'Raise the budget in settings or wait for the daily reset',
  })
}
