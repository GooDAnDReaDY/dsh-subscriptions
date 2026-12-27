import { accountCatalogHasModel, proactiveQuotaDecision } from './routing-reliability.js'
import { matchModelAccountRule } from './routing-rules.js'
import { normalizeScheduleRule, isScheduleActive } from './schedule-rules.js'
import { isQuarantined } from './quarantine.js'
import { resolveContextWindow } from './context-window.js'
import { cooldownBlocks, compareAccountsForRotation, getAccountRemainingPercent, modelFamily, poolBlockReason, qualityForAccount } from './rotate.js'
import { mapFallbackModel, resolveFallbackVendor } from './cascade.js'
import { findPreset, mergePresetRules } from './routing-presets.js'
import { ignoreError } from './catch-log.js'

// #1262: read-only route simulator. It never writes counters, leases, pins,
// cooldowns or history; callers get a trace instead of spending tokens.

export class RouteSimulationError extends Error {
  constructor(message, code = 'ROUTE_SIMULATION_INVALID') {
    super(message)
    this.name = 'RouteSimulationError'
    this.code = code
    this.status = 400
  }
}

const OVERRIDE_REASONS = new Map([
  ['429', 'override_429'],
  ['rate_limit', 'override_429'],
  ['cooldown', 'override_cooldown'],
  ['quarantined', 'override_quarantine'],
  ['quarantine', 'override_quarantine'],
  ['budget_exceeded', 'override_budget'],
  ['budget', 'override_budget'],
  ['quota_exhausted', 'override_quota'],
  ['quota', 'override_quota'],
  ['breaker_open', 'override_breaker'],
  ['provider_outage', 'override_breaker'],
  ['healthy', ''],
  ['ok', ''],
])

function parseAtTime(value) {
  if (value == null || value === '') return Date.now()
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e11 ? value * 1000 : value
  if (typeof value === 'string') {
    const text = value.trim()
    if (/^\d+$/.test(text)) {
      const number = Number(text)
      return number < 1e11 ? number * 1000 : number
    }
    const parsed = Date.parse(text)
    if (Number.isFinite(parsed)) return parsed
  }
  throw new RouteSimulationError('atTime must be an ISO date or epoch timestamp')
}

function normalizeOverrides(raw) {
  if (raw == null) return []
  const rows = []
  if (Array.isArray(raw)) {
    for (const row of raw) {
      if (!row || typeof row !== 'object') throw new RouteSimulationError('each override must be an object')
      rows.push({ target: String(row.accountRef || row.ref || row.provider || '').trim(), status: String(row.status || row.reason || '').toLowerCase() })
    }
  } else if (typeof raw === 'object') {
    for (const [target, status] of Object.entries(raw)) rows.push({ target: String(target).trim(), status: String(status).toLowerCase() })
  } else {
    throw new RouteSimulationError('overrides must be an object or array')
  }
  for (const row of rows) {
    if (!row.target) throw new RouteSimulationError('override target is required')
    if (!OVERRIDE_REASONS.has(row.status)) throw new RouteSimulationError('unknown override status: ' + row.status)
  }
  return rows
}

function modelIdOf(value) {
  return String(typeof value === 'string' ? value : (value && (value.id || value.slug || value.name)) || '')
}

function catalogHasModel(account, model) {
  const available = Array.isArray(account.availableModels) ? account.availableModels : null
  if (available && available.length) return available.some((entry) => modelIdOf(entry) === model)
  return accountCatalogHasModel(account, model)
}

function accountKey(account) {
  return String(account.ref || (account.provider && account.index != null ? account.provider + ':' + account.index : account.id || ''))
}

function providerFromModel(accounts, model) {
  const match = (Array.isArray(accounts) ? accounts : []).find((account) => account && (modelIdOf(model) ? catalogHasModel(account, model) : false))
  return match ? match.provider : ''
}

/**
 * @param {object} input
 * @param {any} input.state  { live: () => config, accounts: any[], checkBudget?: Function }
 */
export function simulateRoute(input = {}, state = {}) {
  const cfg = typeof state.live === 'function' ? state.live() : (state.live || state.config || {})
  const accounts = Array.isArray(state.accounts) ? state.accounts : []
  const presetKey = String(input.preset || '').trim()
  const presetObj = presetKey ? findPreset(cfg.routingPresets, presetKey) : null
  const model = String(input.model || (presetObj && presetObj.model) || '').trim()
  if (!model) throw new RouteSimulationError('model is required')
  const provider = String(input.provider || state.provider || (presetObj && presetObj.provider) || providerFromModel(accounts, model) || '').trim()
  if (!provider) throw new RouteSimulationError('provider is required or cannot be inferred from the model catalogue')
  const atTime = parseAtTime(input.atTime)
  const contextTokens = Math.max(0, Number(input.contextTokens) || 0)
  const hasTools = input.hasTools === true
  const hasImages = input.hasImages === true
  const overrides = normalizeOverrides(input.overrides)
  const knownRefs = new Set(accounts.flatMap((account) => [accountKey(account), account.ref, account.id, account.provider ? account.provider + ':' + account.index : ''].filter(Boolean).map(String)))
  const knownProviders = new Set(accounts.map((account) => String(account.provider || '')).filter(Boolean))
  for (const row of overrides) {
    if (!knownRefs.has(row.target) && !knownProviders.has(row.target)) {
      throw new RouteSimulationError('unknown account or provider in overrides: ' + row.target)
    }
  }
  const overrideFor = (account, key) => {
    const row = overrides.find((item) => item.target === key || item.target === account.ref || item.target === account.provider)
    return row ? row.status : ''
  }
  const scheduleRules = (Array.isArray(cfg.scheduleRules) ? cfg.scheduleRules : []).map(normalizeScheduleRule).filter(Boolean)
  let providerBreakerBlocked = false
  try {
    if (state.providerBreaker && typeof state.providerBreaker.snapshot === 'function') {
      providerBreakerBlocked = state.providerBreaker.snapshot(atTime)
        .some((row) => row && row.provider === provider && (row.state === 'open' || row.state === 'half-open'))
    }
  } catch (err) { ignoreError('route-simulator.js: provider breaker snapshot failed', err) }
  const matchedRules = []
  if (providerBreakerBlocked) matchedRules.push({ type: 'provider_breaker', provider })
  const preset = presetKey
  if (preset) matchedRules.push({ type: 'preset', id: preset, resolved: Boolean(presetObj), name: presetObj ? presetObj.name : null })
  const taskType = String(input.taskType || '').trim()
  if (taskType) matchedRules.push({ type: 'task', id: taskType })
  for (const rule of scheduleRules) {
    if (isScheduleActive(rule, atTime)) matchedRules.push({ type: 'schedule', ...rule })
  }
  const effectiveRules = mergePresetRules(presetObj, cfg.modelAccountRules)
  const modelRule = matchModelAccountRule(effectiveRules, provider, model, accounts)
  if (modelRule) matchedRules.push({ type: 'model_account_rule', account: modelRule })
  if (cfg.smartEscalation && cfg.smartEscalation.enabled === true) matchedRules.push({ type: 'smart_escalation', enabled: true })
  if (cfg.hedging && cfg.hedging.enabled === true) matchedRules.push({ type: 'hedging', enabled: true })

  const scheduleBlocked = new Set()
  for (const rule of scheduleRules) {
    if (isScheduleActive(rule, atTime)) continue
    for (const account of accounts) {
      if (!account) continue
      if (rule.account && rule.account !== (account.ref || account.id)) continue
      if (rule.provider && rule.provider !== account.provider) continue
      scheduleBlocked.add(account.ref || account.id)
    }
  }

  const evaluations = []
  const eligible = []
  for (const account of accounts) {
    if (!account) continue
    const key = accountKey(account)
    const override = overrideFor(account, key)
    const overrideReason = OVERRIDE_REASONS.get(override) || ''
    const plan = account.plan || account.paidTierName || ''
    const window = resolveContextWindow(account.provider || provider, model, plan).window
    const evaluates = { ref: key, provider: account.provider, label: account.label || account.email || key, model, score: 0 }
    let reason = ''
    if (overrideReason) reason = overrideReason
    else if (providerBreakerBlocked) reason = 'provider_breaker'
    else if (account.enabled === false) reason = 'disabled'
    else if (!account.hasToken && account.configured === false) reason = 'no_token'
    else {
      const poolReason = poolBlockReason(account, { provider: account.provider || provider, model })
      if (poolReason) reason = poolReason
      else if (account.provider && account.provider !== provider) reason = 'provider_mismatch'
      else if (!catalogHasModel(account, model)) reason = 'model_not_in_account_catalog'
      else if (account.vipOnly && !input.vip) reason = 'vip_reserved'
      else if (input.tag && Array.isArray(account.tags) && !account.tags.includes(input.tag)) reason = 'tag_mismatch'
      else if (hasTools && account.capabilities && account.capabilities.tools === false) reason = 'capability_mismatch'
      else if (hasImages && account.capabilities && account.capabilities.vision === false) reason = 'capability_mismatch'
      else if (contextTokens > 0 && window < contextTokens) reason = 'context_window'
      else if (scheduleBlocked.has(key) && scheduleBlocked.size < accounts.length) reason = 'schedule_window'
      else if (isQuarantined(account, atTime)) reason = 'quarantine'
      else if (account.cooldownUntil && Number(account.cooldownUntil) > atTime && cooldownBlocks(account, modelFamily(account.provider || provider, model), model, atTime)) reason = 'cooldown'
      else if (proactiveQuotaDecision(account.quota, atTime, input.proactiveMinRemaining ?? 1).block) reason = 'proactive_quota'
    }
    if (reason) {
      evaluations.push({ ...evaluates, eligible: false, excludedReason: reason })
      continue
    }
    const quality = qualityForAccount(account, { model, provider: account.provider || provider, qualitySentinel: state.qualitySentinel })
    const remaining = getAccountRemainingPercent(account)
    const score = Math.round(((remaining == null ? 50 : remaining) * 0.6 + (quality.score || 1) * 40) * 100) / 100
    const row = { ...evaluates, eligible: true, excludedReason: null, score, qualityScore: quality.score, remainingPercent: remaining }
    evaluations.push(row)
    eligible.push({ account, row })
  }

  eligible.sort((a, b) => compareAccountsForRotation(a.account, b.account, {
    rotationStrategy: input.rotationStrategy || cfg.rotationStrategy || 'round-robin',
    qualitySentinel: state.qualitySentinel,
    model,
    provider,
  }, atTime, accounts))

  let selected = null
  if (eligible.length) {
    const forced = modelRule ? eligible.find((entry) => accountKey(entry.account) === modelRule) : null
    const chosen = forced || eligible[0]
    chosen.row.selected = true
    selected = {
      ref: chosen.row.ref,
      provider: chosen.row.provider,
      model,
      reason: forced ? 'model_rule' : 'best_score',
    }
  }

  const fallbackChain = []
  const visited = new Set([provider])
  let cursor = provider
  if (presetObj && Array.isArray(presetObj.fallbackChain)) {
    for (const item of presetObj.fallbackChain) {
      const raw = String(item || '').trim()
      if (!raw) continue
      const [maybeProvider, maybeModel] = raw.includes(':') ? raw.split(':', 2) : [raw, '']
      const nextProvider = maybeProvider || raw
      if (!nextProvider || visited.has(nextProvider)) continue
      visited.add(nextProvider)
      fallbackChain.push({
        provider: nextProvider,
        model: maybeModel || mapFallbackModel(provider, model, nextProvider, cfg.modelEquivalents),
        source: 'preset',
      })
      if (nextProvider !== provider) cursor = nextProvider
    }
  }
  if (cfg.cascadingFallback) {
    const available = [...new Set(accounts.map((account) => account && account.provider).filter(Boolean))]
    for (let depth = 0; depth < 8; depth += 1) {
      const next = resolveFallbackVendor(cursor, available, cfg.cascadingChain, visited, cfg.cascadingFallbackOrder)
      if (!next) break
      visited.add(next)
      fallbackChain.push({ provider: next, model: mapFallbackModel(provider, model, next, cfg.modelEquivalents) })
      cursor = next
    }
  }

  return {
    ok: true,
    selected,
    matchedRules,
    candidates: evaluations.sort((a, b) => Number(b.eligible) - Number(a.eligible) || Number(b.score) - Number(a.score)),
    fallbackChain,
    trace: {
      provider,
      model,
      contextTokens,
      contextWindow: resolveContextWindow(provider, model).window,
      atTime: new Date(atTime).toISOString(),
      hasTools,
      hasImages,
      preset: preset || null,
      taskType: taskType || null,
      candidates: evaluations.length,
      eligible: eligible.length,
    },
  }
}

export function validateSimulationBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new RouteSimulationError('request body must be an object')
  for (const key of ['model', 'provider', 'preset', 'taskType']) {
    if (body[key] != null && typeof body[key] !== 'string') throw new RouteSimulationError(key + ' must be a string')
    if (typeof body[key] === 'string' && body[key].length > 200) throw new RouteSimulationError(key + ' is too long')
  }
  for (const key of ['hasTools', 'hasImages', 'vip']) {
    if (body[key] != null && typeof body[key] !== 'boolean') throw new RouteSimulationError(key + ' must be a boolean')
  }
  if (body.contextTokens != null) {
    const n = Number(body.contextTokens)
    if (!Number.isFinite(n) || n < 0) throw new RouteSimulationError('contextTokens must be a non-negative number')
  }
  try { parseAtTime(body.atTime) } catch (err) { ignoreError('route-simulator.js: atTime validation', err); throw err }
  normalizeOverrides(body.overrides)
  return true
}
