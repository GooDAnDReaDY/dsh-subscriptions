import { ignoreError } from './catch-log.js'
import {
  buildResponseCacheKey,
  defaultResponseCache,
  isCacheableRequest,
  normalizeResponseCacheConfig,
} from './response-cache.js'
import { resolveEffectiveReasoning } from './reasoning-effort.js'
import { getSpeedMode } from './speed-mode.js'
import { resolveSpeed, supportsFastTier } from './account-features.js'

function cacheKeyOptions(options, deps) {
  const sessionId = options.sessionId || options.session_id || options.conversationId
  let reasoning = null
  try {
    reasoning = resolveEffectiveReasoning(sessionId, options)
  } catch (err) { ignoreError('adapter-cache.js: reasoning lookup failed', err) }
  let effectiveSpeed = 'standard'
  if (options.provider === 'codex') {
    try {
      effectiveSpeed = resolveSpeed({
        childSpeed: options.speed,
        sessionSpeed: getSpeedMode(sessionId),
        subagentSpeed: (options.subagent || options.parentSessionId) && typeof deps.subagentSpeed === 'function' ? deps.subagentSpeed() : undefined,
        modelSupportsFast: supportsFastTier(options.model),
      })
    } catch (err) {
      // Let the normal request path surface FAST_UNSUPPORTED; a cache hit must
      // not mask it.
      ignoreError('adapter-cache.js: speed lookup failed, skipping cache', err)
      throw err
    }
  }
  return {
    ...options,
    system: options.system ?? options.systemPrompt ?? '',
    reasoning_effort: (reasoning && reasoning.effort) || options.reasoning_effort || options.reasoningEffort,
    thinkingBudget: (reasoning && reasoning.budgetTokens) || options.thinkingBudget,
    service_tier: options.provider === 'codex' && effectiveSpeed === 'fast' ? 'priority' : options.service_tier,
  }
}

/**
 * #1265: outer stream wrapper for the opt-in deterministic response cache.
 * Kept out of adapter.js so the main request path stays under its size limit.
 */
export async function* streamWithResponseCache({ adapter, options, visited, deps = {} } = {}) {
  const cacheCfg = normalizeResponseCacheConfig(
    typeof deps.responseCache === 'function' ? deps.responseCache() : deps.responseCache,
  )
  const escalationCfg = typeof deps.smartEscalation === 'function' ? deps.smartEscalation() : deps.smartEscalation
  // Escalation may change the model before the request starts; a cache key
  // built from the requested model would then be wrong, so leave it off.
  if (!isCacheableRequest(options, cacheCfg) || (escalationCfg && escalationCfg.enabled === true)) {
    yield* adapter._streamCore(options, visited)
    return
  }
  const cache = deps.responseCacheStore || defaultResponseCache
  cache.configure(cacheCfg, typeof deps.masterKey === 'function' ? deps.masterKey() : (deps.masterKey || ''))
  let key = ''
  try { key = buildResponseCacheKey(cacheKeyOptions(options, deps)) } catch (err) {
    ignoreError('adapter-cache.js: response cache key failed', err)
  }
  if (key) {
    const hit = await cache.get(key)
    if (hit) {
      for (const chunk of hit.chunks) {
        yield chunk && typeof chunk === 'object' && chunk.type === 'finish'
          ? { ...chunk, cacheHit: true }
          : chunk
      }
      if (typeof deps.recordHistory === 'function') {
        try {
          deps.recordHistory({
            provider: options.provider,
            ref: 'LOCAL_CACHE',
            sessionId: options.sessionId || options.session_id || options.conversationId || undefined,
            model: options.model,
            path: '/responses',
            method: 'POST',
              status: 200,
              kind: 'cache_hit',
              cacheHit: true,
              cacheSavedTokens: Number(hit.savedTokens) || 0,
            })
        } catch (err) { ignoreError('adapter-cache.js: cache history', err) }
      }
      return
    }
  }
  const chunks = []
  let success = false
  let savedTokens = 0
  for await (const chunk of adapter._streamCore(options, visited)) {
    chunks.push(chunk)
    yield chunk
    if (chunk && chunk.type === 'finish') {
      const kind = chunk.reason && typeof chunk.reason === 'object' ? chunk.reason.kind : chunk.reason
      if ((kind === 'stop' || kind === 'tool-calls' || kind === 'tool_calls') && !chunk.reason?.failure) success = true
    }
    const usage = chunk && chunk.usage
    if (usage && typeof usage === 'object') {
      const input = Number(usage.inputTokens ?? usage.promptTokens) || 0
      const output = Number(usage.outputTokens ?? usage.completionTokens) || 0
      const total = input + output || Number(usage.totalTokens) || 0
      if (total > savedTokens) savedTokens = total
    }
  }
  if (key && success && !options.signal?.aborted) {
    await cache.set(key, chunks, {
      tokens: savedTokens,
      requestText: JSON.stringify({ messages: options.messages, tools: options.tools }),
      responseText: JSON.stringify(chunks),
    })
  }
}
