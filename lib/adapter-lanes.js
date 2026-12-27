import { evaluateLaneRequest, laneQuotaError } from './priority-lanes.js'
import { getAccountRemainingPercent } from './rotate.js'
import { mapFallbackModel } from './cascade.js'
import { findPreset } from './routing-presets.js'
import { isProvider } from './refs.js'

/**
 * Split the account pool for a non-interactive lane and report the decision
 * that blocked the remaining accounts. Kept outside adapter.js for its 800
 * line budget (#1260).
 */
export function planLaneGate({ config, lane, accounts = [], downgradeAttempted = false } = {}) {
  const allowed = []
  let blocked = null
  for (const account of accounts) {
    const decision = evaluateLaneRequest({
      config,
      lane,
      remainingPercent: getAccountRemainingPercent(account),
      downgradeAttempted,
    })
    if (decision.allowed) allowed.push(account)
    else blocked = decision
  }
  return { accounts: allowed, blocked, filtered: accounts.length - allowed.length }
}

/**
 * Execute the configured exhaustion action. `outcome.handled` tells the caller
 * whether a fallback stream was produced; otherwise the lane error is thrown.
 */
export async function* streamLaneFallback({
  adapter,
  options,
  visited,
  provider,
  effectiveModel,
  lane,
  decision,
  config,
  accounts = [],
  liveCfg = null,
  deps = {},
  outcome = { handled: false },
} = {}) {
  const err = laneQuotaError(decision)
  if (decision.action === 'downgrade') {
    const target = decision.downgradeTarget
    const preset = target ? findPreset(liveCfg && liveCfg.routingPresets, target) : null
    const targetProvider = preset && preset.provider ? preset.provider : target
    const targetModel = preset && preset.model ? preset.model : ''
    if (target === 'ollama' || targetProvider === 'ollama') {
      if (typeof deps.ollamaFallback === 'function') {
        try {
          outcome.handled = true
          yield* deps.ollamaFallback({
            options: { ...options, lane, quotaLanes: config, _laneDowngraded: true },
            provider,
            err,
          })
          return
        } catch (fallbackErr) {
          outcome.handled = false
          if (fallbackErr && fallbackErr.code === 'LANE_QUOTA_RESERVED') throw fallbackErr
          throw err
        }
      }
      return
    }
    const targetAvailable = targetProvider === 'ollama' || isProvider(targetProvider)
    if (!targetAvailable) {
      err.reason = 'downgrade_target_unavailable'
      outcome.reason = 'downgrade_target_unavailable'
      outcome.decision = { ...decision, action: 'reject', reason: 'downgrade_target_unavailable' }
    }
    if (targetAvailable && targetProvider && targetProvider !== provider && !options._laneDowngraded) {
      const mappedModel = targetModel || mapFallbackModel(provider, effectiveModel, targetProvider, liveCfg && liveCfg.modelEquivalents)
      try {
        outcome.handled = true
        yield* adapter._streamCore({
          ...options,
          provider: targetProvider,
          model: mappedModel,
          lane,
          quotaLanes: config,
          _laneDowngraded: true,
        }, visited)
        return
      } catch (downgradeErr) {
        outcome.handled = false
        if (downgradeErr && downgradeErr.code === 'LANE_QUOTA_RESERVED') throw err
        throw downgradeErr
      }
    }
  }
  if (decision.action === 'queue' && config.queueTimeoutMs > 0 && !options._laneQueued) {
    const resets = accounts
      .map((account) => account && account.quota && Number(account.quota.resetAt))
      .filter((value) => Number.isFinite(value) && value > Date.now())
    const waitMs = resets.length ? Math.max(0, Math.min(...resets) - Date.now()) : 0
    if (waitMs > 0 && waitMs <= config.queueTimeoutMs) {
      await new Promise((resolve) => setTimeout(resolve, waitMs))
      outcome.handled = true
      yield* adapter._streamCore({ ...options, lane, quotaLanes: config, _laneQueued: true }, visited)
    }
  }
}
