import { ignoreError, ignoreErr } from './catch-log.js'
import { resolveEffectiveReasoning, modelReasoningInfo } from './reasoning-effort.js'
import { inferModelCapabilities, isDeprecatedId, mergeAccountCatalogs, resolveCatalogSource } from './models-catalog.js'
import { latestPerFamily, filterByEnabledFamilies } from './model-families.js'
import { replayStateKey, unwrapReplayState, wrapReplayState } from './routing-reliability.js'
import { fetchWithTimeout } from "./http.js"
import { LlmAdapter, LlmError, attributionHeaders } from '@deepseek-ai/dsh-llm'
import { displayName } from './refs.js'
import { applyModelSettings, bestAccountPlan } from './model-settings.js'
import { getSpeedMode } from './speed-mode.js'
import { resolveSpeed, supportsFastTier } from './account-features.js'
import { getVendor } from './vendors/index.js'
import { modelCatalog } from './messages.js'
import { streamWithRotation } from './stream-rotate.js'
import { checkQuotaThresholds } from './alerts.js'
import { readTextLimited } from './http-json.js'
import { pickFetch } from './proxy.js'
import { quotaSnapshot, parseBody } from './ratelimit.js'
import { toTokenUsage } from './wire.js'
import { isSwitchableError } from './rotate.js'
import { recordSessionCacheSample } from './session-pin.js'
import { hydrateAttachmentImages } from './images.js'
import { detectTaskRequirements, filterAccountsForTask } from './task-routing.js'
import { budgetError } from './budget-guard.js'
import { defaultQualitySentinel, SMALL_TRUNCATED_TOKENS } from './quality-sentinel.js'
import { defaultFlightRecorder } from './flight-recorder.js'

// #94: isDeprecatedId imported from ./models-catalog.js

function asLlmError(err) {
  if (err instanceof LlmError) return err
  const code = (err && err.code) || 'VENDOR'
  const message = String((err && err.message) || err || 'vendor error')
  try {
    const out = new LlmError(message, code)
    if (err && err.validationUrl) out.validationUrl = err.validationUrl
    if (err && err.retryAfterMs != null) out.retryAfterMs = err.retryAfterMs
    if (err && err.resetAt != null) out.resetAt = err.resetAt
    if (err && err.retryAfter != null) out.retryAfter = err.retryAfter
    return out
  } catch {
    return err
  }
}

export class SubscriptionAdapter extends LlmAdapter {
  constructor(deps) {
    super()
    this.deps = deps
    this.disposed = false
  }

  dispose() {
    this.disposed = true
  }

  providerInfo(provider) {
    return { id: provider, name: displayName(provider) }
  }

  providerRetryPolicy() {
    return undefined
  }

  async catalog(provider, { picker = false } = {}) {
    const accounts = await this.deps.listAccounts(provider)
    const cfg = this.deps.vendorConfig(provider)
    const builtin = modelCatalog(provider, cfg ? cfg.models : undefined)
    const targetAccount = accounts.find((a) => a.hasToken)
    let targetLive = null
    const targetCached = targetAccount && typeof this.deps.getDynamicModels === 'function'
      ? this.deps.getDynamicModels(targetAccount.ref)
      : null

    // #27: resolution runs on every request. Do not hit live metadata when a
    // last-known-good per-account snapshot already exists; background refresh
    // updates it without turning a temporary metadata outage into a capability
    // verdict.
    if (targetAccount && !(Array.isArray(targetCached) && targetCached.length)) {
      const baseFetch = pickFetch(this.deps, targetAccount.ref)
      const listModelsFetch = (url, init, opts) =>
        fetchWithTimeout(baseFetch, url, init, { timeoutMs: 15000, ...(opts || {}) })
      try {
        const blob = await this.deps.ensureFresh(
          provider,
          await this.deps.loadBlob(targetAccount.ref),
          targetAccount.ref,
        )
        const live = await getVendor(provider).listModels(blob, cfg, listModelsFetch)
        if (Array.isArray(live) && live.length) {
          targetLive = live
          if (typeof this.deps.rememberDynamicModels === 'function') {
            this.deps.rememberDynamicModels(targetAccount.ref, live)
          }
        }
      } catch (err) { ignoreError("adapter.js: #828: keep last-known-good / built-in catalog", err) }
    }

    // #797: build the picker union from each account's own catalog. Live data
    // is only fetched for the primary account here; background refresh fills
    // the rest without blocking the picker.
    const entries = []
    for (const account of accounts) {
      if (!account || !account.hasToken) continue
      const cached = typeof this.deps.getDynamicModels === 'function'
        ? this.deps.getDynamicModels(account.ref)
        : null
      const resolved = resolveCatalogSource({
        live: account === targetAccount ? targetLive : null,
        cached,
        builtin,
      })
      entries.push({
        ref: account.ref,
        label: account.label || account.email || account.ref,
        models: resolved.models,
        source: resolved.source,
      })
    }
    if (!entries.length) entries.push({ models: builtin, source: 'builtin' })

    let models = mergeAccountCatalogs(entries)
    // #94: optionally hide test/preview/beta/legacy ids from the picker.
    if (picker && typeof this.deps.hideDeprecatedModels === 'function' && this.deps.hideDeprecatedModels()) {
      models = models.filter((m) => !isDeprecatedId(String((m && m.id) || '')))
    }
    // Enrich models with provider and confirmed capability tags (#507)
    models = models.map((m) => {
      if (!m) return m
      const prov = (!m.provider || m.provider === "custom") ? provider : m.provider
      const caps = inferModelCapabilities(prov, m.id)
      return {
        ...m,
        provider: prov,
        contextWindow: m.contextWindow || caps.contextWindow,
        contextLabel: caps.contextLabel,
        ...(m.maxOutputTokens ? { maxOutputTokens: Number(m.maxOutputTokens) } : {}),
        capabilities: Array.isArray(m.capabilities) && m.capabilities.length ? m.capabilities : caps.capabilities,
      }
    })
    return applyModelSettings(provider, models, this.deps.live ? this.deps.live() : {}, bestAccountPlan(accounts))
  }

  async listModels(provider) {
    const models = await this.catalog(provider, { picker: true })
    const config = this.deps.live ? this.deps.live() : {}
    const slots = (Array.isArray(config.slots) ? config.slots : []).filter((slot) => slot && slot.provider === provider)
    const restrictions = slots.map((slot) => slot.enabledFamilies).filter(Array.isArray)
    let filtered = models
    if (restrictions.length && restrictions.length === slots.length) {
      const allowed = [...new Set(restrictions.flat().map((value) => String(value || '').toLowerCase()).filter(Boolean))]
      if (allowed.length) filtered = filterByEnabledFamilies(models, allowed)
    }
    return latestPerFamily(filtered)
  }

  imageRequestPricing() {
    return undefined
  }

  async resolveModel(provider, model) {
    // Historical session ids must resolve even when the picker shows only the
    // latest evergreen family member.
    const rows = await this.catalog(provider)
    const found = rows.find((row) => row && row.id === model)
    const reasoningMeta = modelReasoningInfo(provider, model, rows) || (found && found.reasoning)
    if (found) {
      return {
        provider,
        id: model,
        name: found.name || model,
        ...(found.description ? { description: found.description } : {}),
        ...(found.inputModalities ? { inputModalities: found.inputModalities } : {}),
        ...(found.contextWindow ? { context: { contextWindow: found.contextWindow } } : {}),
        ...(found.maxOutputTokens ? { maxOutputTokens: found.maxOutputTokens } : {}),
        ...(reasoningMeta ? { reasoning: reasoningMeta } : {}),
      }
    }
    return { provider, id: model, name: model, ...(reasoningMeta ? { reasoning: reasoningMeta } : {}) }
  }

  async prepareCall(provider, model, signal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    }
  }

  async *stream(options, visited = new Set()) {
    const provider = options.provider
    const deps = this.deps
    let yieldedAny = false
    try {
      if (typeof deps.refreshUsage === 'function') {
        try {
          const p = deps.refreshUsage(provider)
          if (p && typeof p.catch === 'function') p.catch(ignoreErr('adapter.js: refreshUsage'))
        } catch (err) { ignoreError("adapter.js: fire-and-forget background usage refresh", err) }
      }
      const effectiveAutoPacing = options.autoPacing !== undefined
        ? options.autoPacing
        : (typeof deps.autoPacing === 'function' ? deps.autoPacing() : (deps.autoPacing ?? true))
      const effectiveDrainBeforeReset = options.drainBeforeReset !== undefined
        ? options.drainBeforeReset
        : (typeof deps.drainBeforeReset === 'function' ? deps.drainBeforeReset() : (deps.drainBeforeReset ?? false))
      const effectiveDrainSafetyPercent = options.drainSafetyPercent !== undefined
        ? options.drainSafetyPercent
        : (typeof deps.drainSafetyPercent === 'function' ? deps.drainSafetyPercent() : (deps.drainSafetyPercent ?? 5))
      const effectiveRotationStrategy = options.rotationStrategy !== undefined
        ? options.rotationStrategy
        : (typeof deps.rotationStrategy === 'function' ? deps.rotationStrategy() : (deps.rotationStrategy ?? 'round-robin'))
      const effectiveSoftFailureSentinel = options.enableSoftFailureSentinel !== undefined
        ? options.enableSoftFailureSentinel
        : (typeof deps.enableSoftFailureSentinel === 'function' ? deps.enableSoftFailureSentinel() : (deps.enableSoftFailureSentinel ?? true))
      const sessionId = options.sessionId || options.session_id || options.conversationId
      const effectiveReasoning = resolveEffectiveReasoning(sessionId, options)
      const decisionTrace = {}
      const hydratedOptions = {
        ...options,
        messages: await hydrateAttachmentImages(
          options.messages,
          typeof deps.attachments === 'function' ? deps.attachments() : null,
          options.signal,
        ),
      }
      const poolEnabled = typeof deps.poolEnabled === 'function' ? deps.poolEnabled() !== false : true
      const defaultRef = typeof deps.defaultAccountRef === 'function' ? deps.defaultAccountRef(provider) : null
      const effectiveSpeed = provider === 'codex'
        ? resolveSpeed({
          childSpeed: options.speed,
          sessionSpeed: getSpeedMode(sessionId),
          subagentSpeed: (options.subagent || options.parentSessionId) && typeof deps.subagentSpeed === 'function' ? deps.subagentSpeed() : undefined,
          modelSupportsFast: supportsFastTier(options.model),
        })
        : 'standard'
      const streamOptions = {
        ...hydratedOptions,
        sessionId: sessionId || undefined,
        ...(provider === 'codex' && effectiveSpeed === 'fast' ? { service_tier: 'priority' } : {}),
        ...(effectiveReasoning.effort ? { reasoningEffort: effectiveReasoning.effort } : {}),
        ...(effectiveReasoning.budgetTokens ? { thinkingBudget: effectiveReasoning.budgetTokens } : {}),
        // #830: kill switch. With no default account, use a sentinel that
        // intentionally matches nothing, so the error is explicit and there
        // is no silent fallback to another account.
        ...(!poolEnabled ? { onlyRef: defaultRef || '__no_default_account__' } : {}),
        ...(defaultRef ? { defaultRef } : {}),
        _decisionTrace: decisionTrace,
        promptCacheTtlMs: typeof deps.promptCacheTtlMs === 'function' ? deps.promptCacheTtlMs() : 0,
        proactiveGuard: typeof deps.proactiveGuard === 'function' ? deps.proactiveGuard() : false,
        proactiveMinRemaining: typeof deps.proactiveMinRemaining === 'function' ? deps.proactiveMinRemaining() : 1,
        autoPacing: effectiveAutoPacing,
        drainBeforeReset: effectiveDrainBeforeReset,
        drainSafetyPercent: effectiveDrainSafetyPercent,
        rotationStrategy: effectiveRotationStrategy,
        modelAccountRules: typeof deps.modelAccountRules === 'function' ? deps.modelAccountRules() : [],
        provider,
        enableSoftFailureSentinel: effectiveSoftFailureSentinel,
        rateLimitWait: typeof deps.rateLimitWait === 'function' ? deps.rateLimitWait() : deps.rateLimitWait,
        rateLimitMaxWaitMs: typeof deps.rateLimitMaxWaitMs === 'function' ? deps.rateLimitMaxWaitMs() : deps.rateLimitMaxWaitMs,
        enableQueue: typeof deps.enableQueue === 'function' ? deps.enableQueue() : deps.enableQueue,
        queueTimeoutMs: typeof deps.queueTimeoutMs === 'function' ? deps.queueTimeoutMs() : deps.queueTimeoutMs,
        maxQueueSize: typeof deps.maxQueueSize === 'function' ? deps.maxQueueSize() : deps.maxQueueSize,
      }
      const taskRouting = typeof deps.taskRouting === 'function' ? deps.taskRouting() : (deps.taskRouting || 'off')
      let taskAccounts = await deps.listAccounts(provider)
      if (taskRouting === 'strict' || taskRouting === 'warn') {
        // #1209: shape analysis walks the whole hydrated conversation. When
        // routing is off its result cannot change the request, so do not pay
        // for it on the hot path.
        const requirements = detectTaskRequirements({
          messages: hydratedOptions.messages,
          tools: hydratedOptions.tools,
          maxTokens: hydratedOptions.max_tokens || hydratedOptions.maxTokens,
        })
        decisionTrace.task = requirements
        const compatible = filterAccountsForTask(taskAccounts, requirements)
        if (compatible.length) taskAccounts = compatible
        else if (taskRouting === 'strict') {
          throw Object.assign(new Error('no account supports this request (' + [
            requirements.vision ? 'vision' : '',
            requirements.tools ? 'tools' : '',
            requirements.estimatedTotalTokens ? '≈' + requirements.estimatedTotalTokens + ' tokens' : '',
          ].filter(Boolean).join(', ') + ')'), { code: 'NO_COMPATIBLE_ACCOUNT', status: 400 })
        }
      }
      if (typeof deps.checkBudget === 'function') {
        const violation = deps.checkBudget(provider, sessionId)
        if (violation && violation.exceeded) throw budgetError(violation)
      }
      for await (const event of streamWithRotation({
        accounts: taskAccounts,
        nowMs: () => Date.now(),
        cooldownMs: deps.cooldownMs(),
        switchAtRemaining: typeof deps.switchAtRemaining === 'function' ? deps.switchAtRemaining() : (deps.switchAtRemaining ?? 0),
        options: streamOptions,
        webhookUrl: typeof deps.webhookUrl === 'function' ? deps.webhookUrl() : deps.webhookUrl,
        fetchImpl: deps.fetchImpl || fetch,
        concurrencyQueue: deps.concurrencyQueue,
        onCooldown: (account) => {
          if (typeof deps.rememberCooldown === 'function') {
            // #36: persist why, not only until when.
            deps.rememberCooldown(account.ref, account.cooldownUntil, account.cooldownFamilies || null, account.cooldownModels || null, account.cooldownReason || null)
          }
          if (typeof deps.rememberQuarantine === 'function') {
            const currentQ = typeof deps.getQuarantine === 'function' ? deps.getQuarantine(account.ref) : null
            if (currentQ && currentQ.attempts && currentQ.attempts > 1) {
              deps.rememberQuarantine(account.ref, currentQ.reason, currentQ.until, currentQ.attempts)
            } else {
              deps.rememberQuarantine(account.ref, account.quarantineReason || 'RATE_LIMIT', account.quarantineUntil || account.cooldownUntil, account.quarantineAttempts || 1)
            }
          }
          if (account.quarantineReason === 'REVOKED' || account.isRevoked) {
            if (typeof deps.recordBroken === 'function') deps.recordBroken(account.ref)
          }
          if (typeof deps.recordSwitch === 'function') deps.recordSwitch(account.ref)
        },
        streamOnce: async function* (account, opts) {
          const t0 = Date.now()
          let firstChunkTime = null
          let outputTokens = 0
          let inputTokens = 0
          let reasoningTokens = 0
          let cacheReadTokens = 0
          let cacheWriteTokens = 0
          let approxChars = 0
          let completed = false
          let sawFinish = false
          let finishReason = null
          let errorCaught = null
          let finalized = false
          let blob = null
          // #1268: signals come from canonical DSH events, never from raw
          // response text. Only their numeric aggregates leave this scope.
          let httpStatus = 200
          let sawText = false
          const toolCalls = new Map()
          // #1267: the recorder needs the wire status, endpoint and headers of
          // the exchange that failed; all of them are already in scope here.
          let sawResponse = false
          let httpFailureRecorded = false
          let requestEndpoint = ''
          let requestMethod = 'POST'
          let responseHeaders = null
          let sseTail = ''

          const hasMalformedToolCall = (requestOptions) => {
            if (toolCalls.size === 0) return false
            const toolDefs = Array.isArray(requestOptions && requestOptions.tools) ? requestOptions.tools : []
            const allowedNames = new Set(toolDefs
              .map((tool) => tool && (tool.name || (tool.function && tool.function.name)))
              .filter(Boolean))
            for (const call of toolCalls.values()) {
              if (!call.name || (allowedNames.size > 0 && !allowedNames.has(call.name))) return true
              const args = String(call.args || '').trim()
              if (!args) continue
              try {
                JSON.parse(args)
              } catch (err) {
                ignoreError('adapter.js: tool-call arguments are not valid JSON', err)
                return true
              }
            }
            return false
          }

          const recordFlightFailure = (input) => {
            try {
              const recorder = deps.flightRecorder || defaultFlightRecorder
              if (!recorder || typeof recorder.recordFailure !== 'function') return
              recorder.recordFailure({
                vendor: provider,
                accountRef: account.ref,
                model: (opts && opts.model) || options.model,
                endpoint: requestEndpoint,
                method: requestMethod,
                messages: opts && opts.messages,
                tools: opts && opts.tools,
                responseHeaders,
                responseStatus: httpStatus,
                ...input,
              })
            } catch (err) {
              ignoreError('adapter.js: flight recorder must not affect the response', err)
            }
          }

          const finalizeOnce = (outcome, extraStatus) => {
            if (finalized) return
            finalized = true

            if (!outputTokens && approxChars > 0) {
              outputTokens = Math.max(1, Math.round(approxChars / 4))
            }

            const totalMs = Date.now() - t0
            const ttftMs = firstChunkTime !== null ? Math.max(0, firstChunkTime - t0) : null
            const genMs = (firstChunkTime !== null && totalMs > ttftMs) ? (totalMs - ttftMs) : 0
            const tps = (outputTokens > 0 && genMs > 0)
              ? Math.round((outputTokens / (genMs / 1000)) * 10) / 10
              : null

            let status = 200
            if (outcome === 'error') {
              status = extraStatus || (errorCaught && (errorCaught.status || errorCaught.statusCode)) || (errorCaught && errorCaught.code === 'QUOTA' ? 429 : 500)
            } else if (outcome === 'cancel') {
              status = 499
            } else if (outcome === 'runaway') {
              status = 200
            }

            if (outcome === 'success') {
              if (typeof deps.recordSuccess === 'function') deps.recordSuccess(account.ref)
            }

            // #1268: feed the passive quality sentinel from the real request
            // path. A user cancel is not a provider fault, and non-200 replies
            // belong to the error breakers, so both are skipped here.
            const malformedToolCall = hasMalformedToolCall(opts)
            if (outcome !== 'cancel' && sawResponse && httpStatus === 200) {
              const sentinel = deps.qualitySentinel || defaultQualitySentinel
              if (sentinel && typeof sentinel.record === 'function') {
                try {
                  const finishKind = finishReason && typeof finishReason === 'object' ? finishReason.kind : finishReason
                  const errorText = String((errorCaught && (errorCaught.message || errorCaught.code)) || '')
                  const truncated = (finishKind === 'max-tokens' && outputTokens > 0 && outputTokens <= SMALL_TRUNCATED_TOKENS)
                    || (outcome === 'error' && (/INCOMPLETE|terminated unexpectedly|stream finished with error/i.test(errorText)))
                  const emptyResponse = outcome !== 'error' && !sawText && toolCalls.size === 0
                  sentinel.record({
                    vendor: provider,
                    model: (opts && opts.model) || options.model,
                    accountRef: account.ref,
                    status: httpStatus,
                    malformedToolCall,
                    emptyResponse,
                    truncated,
                    outputTokens,
                    tps,
                  })
                } catch (err) { ignoreError("adapter.js: quality sentinel must not affect the response", err) }
              }
            }

            // #1267: capture anomalous exchanges that the HTTP layer sees as a
            // success or that never produced a response. HTTP >= 400 is
            // recorded where the response body is available (quotaFetch).
            if (outcome !== 'cancel' && !httpFailureRecorded) {
              const finishKind = finishReason && typeof finishReason === 'object' ? finishReason.kind : finishReason
              const errorText = String((errorCaught && (errorCaught.message || errorCaught.code)) || '')
              let flightReason = null
              if (malformedToolCall) flightReason = 'invalid_tool_call'
              else if (outcome === 'error' && !sawResponse) flightReason = 'network_error'
              else if (outcome === 'error' && httpStatus === 200
                && (finishKind === 'error' || /INCOMPLETE|terminated unexpectedly|stream finished with error/i.test(errorText))) {
                flightReason = 'sse_abort'
              }
              if (flightReason) {
                recordFlightFailure({
                  reason: flightReason,
                  responseStatus: sawResponse ? httpStatus : 0,
                  timings: { ttftMs, totalMs },
                  ...(flightReason === 'sse_abort' && sseTail ? { sseTail } : {}),
                  error: errorCaught
                    ? { code: errorCaught.code || errorCaught.name || '', message: errorCaught.message || String(errorCaught) }
                    : { code: 'INVALID_TOOL_CALL', message: 'tool call arguments are invalid or the tool name is unknown' },
                })
              }
            }

            if (typeof deps.recordHistory === 'function') {
              try {
                deps.recordHistory({
                  provider,
                  ref: account.ref,
                  sessionId: sessionId || undefined,
                  model: (opts && opts.model) || null,
                  path: '/responses',
                  method: 'POST',
                  status,
                  outcome,
                  ms: totalMs,
                  ttftMs,
                  tps,
                  inputTokens: inputTokens || undefined,
                  outputTokens: outputTokens || undefined,
                  reasoningTokens: reasoningTokens || undefined,
                  cacheReadTokens: cacheReadTokens || undefined,
                  cacheWriteTokens: cacheWriteTokens || undefined,
                  kind: 'stream',
                  ...(outcome === 'error' && errorCaught ? { error: errorCaught.message || String(errorCaught) } : {}),
                  ...(outcome === 'runaway' ? { reason: finishReason || (opts && opts._runawayState && opts._runawayState.reason) || 'runaway_loop_detected' } : {}),
                  ...(decisionTrace && decisionTrace.attempts && decisionTrace.attempts.length ? { decisionTrace } : {}),
                })
              } catch (err) { ignoreError("adapter.js: ignore quota capture failure", err) }
            }

            if (outcome === 'success' && sessionId) {
              recordSessionCacheSample(sessionId, {
                accountRef: account.ref,
                provider,
                model: (opts && opts.model) || options.model,
                cacheReadTokens,
                cacheWriteTokens,
                success: true,
              })
            }
          }

          const vendor = getVendor(provider)
          // ponytail: capture x-ratelimit headers without touching vendors
          const baseFetch = pickFetch(deps, account.ref)
          const quotaFetch = async (url, init) => {
            const res = await fetchWithTimeout(baseFetch, url, init, { timeoutMs: 60000, stream: true })
            // #1268: the wire status is what the sentinel classifies; an SSE
            // abort later must still count as an HTTP-200 exchange.
            httpStatus = Number(res.status) || 200
            sawResponse = true
            requestEndpoint = String(url || '')
            requestMethod = String((init && init.method) || 'POST')
            responseHeaders = res.headers
            let errorText = null
            try {
              const snap = quotaSnapshot(provider, res.headers, null, Date.now())
              if (snap && typeof deps.rememberQuota === "function") {
                deps.rememberQuota(account.ref, snap)
                if (snap.usedPercent != null) {
                  const th = typeof deps.alertThresholds === 'function' ? deps.alertThresholds() : deps.alertThresholds
                  const wh = typeof deps.webhookUrl === 'function' ? deps.webhookUrl() : deps.webhookUrl
                  checkQuotaThresholds({
                    ref: account.ref,
                    provider,
                    usedPercent: snap.usedPercent,
                    thresholds: th,
                    webhookUrl: wh,
                    fetchImpl: deps.fetchImpl || fetch,
                  })
                }
              }
            } catch (err) { ignoreError("adapter.js: ignore quota capture failure", err) }
            if (!res.ok && res.clone) {
              try {
                const textPromise = readTextLimited(res.clone(), 256 * 1024)
                const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 5000))
                const txt = await Promise.race([textPromise, timeoutPromise])
                errorText = txt
                let j=null; try { j = JSON.parse(txt) } catch { j = null }
                if (j) {
                  const b = parseBody(provider, j, Date.now())
                  if (b) {
                    const snap2 = quotaSnapshot(provider, res.headers, j, Date.now())
                    if (snap2) {
                      deps.rememberQuota(account.ref, snap2)
                      if (snap2.usedPercent != null) {
                        const th = typeof deps.alertThresholds === 'function' ? deps.alertThresholds() : deps.alertThresholds
                        const wh = typeof deps.webhookUrl === 'function' ? deps.webhookUrl() : deps.webhookUrl
                        checkQuotaThresholds({
                          ref: account.ref,
                          provider,
                          usedPercent: snap2.usedPercent,
                          thresholds: th,
                          webhookUrl: wh,
                          fetchImpl: deps.fetchImpl || fetch,
                        })
                      }
                    }
                  }
                }
              } catch (err) { ignoreError("adapter.js: ignore quota capture failure", err) }
            }
            if (!res.ok && Number(res.status) >= 400) {
              // #1267: a failed exchange is recorded with its sanitized body,
              // wire status and timing. recorder failures stay swallowed.
              httpFailureRecorded = true
              recordFlightFailure({
                reason: 'http_error',
                responseStatus: Number(res.status) || 0,
                responseHeaders: res.headers,
                errorBody: errorText,
                timings: { ttftMs: null, totalMs: Date.now() - t0 },
              })
            }
            return res
          }

          try {
            // Warmup probe check for accounts returning from quarantine (#350)
            if (typeof deps.probeWarmup === "function") {
              const qUntil = Number(account.quarantineUntil || 0)
              if (qUntil > 0 && qUntil <= Date.now()) {
                const probeFetch = typeof deps.fetchForRef === 'function'
                  ? deps.fetchForRef(account.ref)
                  : (typeof deps.fetchFor === 'function' ? deps.fetchFor(account.ref) : (deps.fetchImpl || fetch))
                const probeCfg = typeof deps.vendorConfig === 'function' ? (deps.vendorConfig(provider) || {}) : {}
                const probeResult = await deps.probeWarmup(account.ref, async () => {
                  if (vendor && typeof vendor.check === "function") {
                    const probeBlob = await deps.ensureFresh(provider, await deps.loadBlob(account.ref), account.ref)
                    await vendor.check(probeBlob, probeCfg, probeFetch)
                  }
                })
                if (probeResult && !probeResult.success) {
                  const err = probeResult.error || new Error("warmup probe failed")
                  err.code = "QUOTA"
                  err.isWarmupProbeFailure = true
                  err.warmupAccount = probeResult.account
                  throw err
                }
              }
            }

            blob = await deps.ensureFresh(provider, await deps.loadBlob(account.ref), account.ref)
            if (typeof deps.rememberRequest === 'function') deps.rememberRequest(account.ref)
            const replayKey = replayStateKey(provider, account.ref, opts && opts.model)
            const safeOptions = {
              ...opts,
              messages: (Array.isArray(opts.messages) ? opts.messages : []).map((message) => {
                if (!message || !message.replayState) return message
                const replay = unwrapReplayState(message.replayState, replayKey)
                if (replay.matched) return { ...message, replayState: replay.state }
                const copy = { ...message }
                delete copy.replayState
                return copy
              }),
            }
            for await (const chunk of vendor.streamOnce({
              blob,
              accountId: account.id || account.ref,
              options: safeOptions,
              fetchImpl: quotaFetch,
              headers: attributionHeaders(),
              config: deps.vendorConfig(provider),
              signal: opts.signal,
              saveBlob: (next) => deps.saveBlob(account.ref, next),
            })) {
              if (firstChunkTime === null) {
                firstChunkTime = Date.now()
              }
              if (chunk && typeof chunk === 'object') {
                if (chunk.type === 'finish') {
                  sawFinish = true
                  finishReason = chunk.reason
                  if (chunk.replayState) chunk.replayState = wrapReplayState(chunk.replayState, replayKey)
                } else if (chunk.type === 'usage' && chunk.usage) {
                  const u = toTokenUsage(chunk.usage)
                  if (u && typeof u.outputTokens === 'number' && u.outputTokens > 0) {
                    outputTokens = u.outputTokens
                  }
                  if (u && typeof u.inputTokens === 'number') {
                    inputTokens = u.inputTokens
                  }
                  if (u && typeof u.reasoningTokens === 'number') {
                    reasoningTokens = u.reasoningTokens
                  }
                  if (u && typeof u.cacheReadTokens === 'number') {
                    cacheReadTokens = u.cacheReadTokens
                  }
                  if (u && typeof u.cacheWriteTokens === 'number') {
                    cacheWriteTokens = u.cacheWriteTokens
                  }
                } else if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
                  approxChars += chunk.text.length
                  if (chunk.text.trim()) sawText = true
                  sseTail = (sseTail + chunk.text).slice(-2048)
                } else if (chunk.type === 'tool-call-delta') {
                  const index = chunk.index ?? 0
                  const call = toolCalls.get(index) || { name: '', args: '' }
                  if (chunk.name) call.name = String(chunk.name)
                  if (typeof chunk.argumentsDelta === 'string') call.args += chunk.argumentsDelta
                  toolCalls.set(index, call)
                }
              }
              yield chunk
            }
            completed = true
          } catch (err) {
            errorCaught = err
            if (err && (err.code === 'QUOTA' || err.code === 'QUOTA_EXCEEDED' || err.status === 429)) {
              if (typeof deps.recordExhaust === 'function') deps.recordExhaust(account.ref)
            } else if (err && (err.status === 401 || err.status === 403 || err.code === 'TOKEN_REVOKED' || err.code === 'BROKEN')) {
              if (typeof deps.recordBroken === 'function') deps.recordBroken(account.ref)
            }
            if (err && err.code === 'VALIDATION_REQUIRED' && err.validationUrl && blob) {
              await deps.saveBlob(account.ref, {
                ...blob,
                validationUrl: err.validationUrl,
                validationMessage: String(err.message || ''),
              })
            }
            throw err
          } finally {
            const isFinishError = finishReason && (
              finishReason.kind === 'error' ||
              finishReason === 'error' ||
              (typeof finishReason === 'object' && Boolean(finishReason.failure))
            )
            if (errorCaught || isFinishError) {
              if (!errorCaught && isFinishError) {
                errorCaught = new Error(
                  typeof finishReason === 'object' && finishReason.failure
                    ? (finishReason.failure.message || finishReason.failure.code || 'stream finished with error')
                    : 'stream finished with error'
                )
              }
              finalizeOnce('error')
            } else if (opts && opts._runawayState && opts._runawayState.tripped) {
              finalizeOnce('runaway')
            } else if (completed || sawFinish) {
              finalizeOnce('success')
            } else if (opts && opts.signal && opts.signal.aborted) {
              finalizeOnce('cancel', 499)
            } else {
              finalizeOnce('cancel', 499)
            }
          }
        },
      })) {
        if (event && event.type === 'usage') {
          const safeUsage = toTokenUsage(event.usage)
          if (!safeUsage) continue
          yieldedAny = true
          yield { ...event, usage: safeUsage }
          continue
        }
        yieldedAny = true
        yield event
      }
      return
    } catch (err) {
      // #349 & #361: opt-in cascading cross-vendor fallback with abort and cycle checks
      if (!yieldedAny && !options.signal?.aborted && isSwitchableError(err) && typeof deps.cascadingFallback === 'function') {
        try {
          for await (const event of deps.cascadingFallback({ options, provider, err, visited })) {
            yieldedAny = true
            yield event
          }
          return
        } catch (cascadeErr) {
          err = cascadeErr
        }
      }
      // #91: when the whole pool is exhausted and nothing has been streamed
      // yet, continue seamlessly on local Ollama instead of failing the chat.
      if (!yieldedAny && !options.signal?.aborted && typeof deps.ollamaFallback === 'function') {
        yield* deps.ollamaFallback({ options, provider, err })
        return
      }
      throw asLlmError(err)
    }
  }
}