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
import { createAttemptTracker } from './adapter-observability.js'
import { createTurnObserver, decideEscalation, detectRepeatedToolCalls, matchEscalationPair, normalizeSmartEscalationConfig, settleEscalation } from './smart-escalation.js'
import { isHedgeLostError, normalizeHedgingConfig } from './hedged-request.js'
import { computePrefixHash } from './prefix-affinity.js'
import { streamWithResponseCache } from './adapter-cache.js'
import { accountIdForRef, publishFederationEvent } from './pool-federation.js'
import { classifyLane, laneQuotaError, normalizeQuotaLanesConfig } from './priority-lanes.js'
import { planLaneGate, streamLaneFallback } from './adapter-lanes.js'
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
    yield* streamWithResponseCache({ adapter: this, options, visited, deps: this.deps })
  }

  async *_streamCore(options, visited = new Set()) {
    const provider = options.provider
    const deps = this.deps
    const sessionId = options.sessionId || options.session_id || options.conversationId
    const lane = classifyLane(options)
    const liveCfg = typeof deps.live === 'function' ? deps.live() : null
    const quotaLanesConfig = normalizeQuotaLanesConfig(
      typeof deps.quotaLanes === 'function' ? deps.quotaLanes() : (deps.quotaLanes || (liveCfg && liveCfg.quotaLanes)),
    )
    let yieldedAny = false
    let escalation = null
    let turnObserver = null
    // #1269: settle exactly once per request, whether it delivered or failed.
    const finishEscalationTurn = (failed, failure = null) => {
      if (turnObserver) {
        try {
          turnObserver.finish({
            error: failed,
            errorCode: failure && (failure.code || failure.status || failure.name),
          })
        } catch (err) { ignoreError('adapter.js: escalation observer finish failed', err) }
      }
      if (escalation) {
        try { settleEscalation(sessionId, { escalated: escalation.escalate, success: !failed }) } catch (err) { ignoreError('adapter.js: escalation settle failed', err) }
      }
    }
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
      // #1269: decide the escalated model before the first byte is requested.
      // Only turn-level evidence is used here (per-session signals and the
      // repeated tool-call pattern in the conversation); text that is already
      // streaming is never switched or duplicated.
      const smartEscalationConfig = normalizeSmartEscalationConfig(
        typeof deps.smartEscalation === 'function' ? deps.smartEscalation() : deps.smartEscalation,
      )
      // A cascading fallback inherits the already-escalated model; it must not
      // run the escalation bookkeeping for the same user turn a second time.
      const escalationManaged = options._escalationManaged !== false
      if (escalationManaged && smartEscalationConfig.enabled && sessionId) {
        const requestedModel = String(options.model || '')
        const pairPreview = matchEscalationPair(smartEscalationConfig.pairs, requestedModel)
        const escalationAccounts = pairPreview ? await deps.listAccounts(provider) : null
        const historyRepeat = smartEscalationConfig.escalateOnToolLoopCount > 0
          ? detectRepeatedToolCalls(hydratedOptions.messages, smartEscalationConfig.escalateOnToolLoopCount)
          : null
        let budgetBlocked = false
        if (typeof deps.checkBudget === 'function') {
          const violation = deps.checkBudget(provider, sessionId)
          budgetBlocked = Boolean(violation && violation.exceeded)
        }
        escalation = decideEscalation({
          sessionId,
          model: requestedModel,
          config: smartEscalationConfig,
          accounts: escalationAccounts,
          provider,
          budgetBlocked,
          historyRepeated: historyRepeat && historyRepeat.repeated ? historyRepeat : false,
        })
        decisionTrace.escalation = {
          escalate: escalation.escalate,
          from: escalation.from,
          to: escalation.to,
          reason: escalation.reason,
          blocked: escalation.blocked,
          sticky: escalation.sticky,
          turnsRemaining: escalation.turnsRemaining,
          ...(historyRepeat && historyRepeat.repeated
            ? { historyRepeat: { count: historyRepeat.count, signature: historyRepeat.signature, name: historyRepeat.name } }
            : {}),
        }
      }
      const effectiveModel = escalation && escalation.escalate ? escalation.to : options.model
      // The escalated model can have its own reasoning default and fast-tier
      // support, so both are resolved against the model that will actually run.
      const effectiveReasoning = resolveEffectiveReasoning(sessionId, { ...options, model: effectiveModel })
      const effectiveSpeed = provider === 'codex'
        ? resolveSpeed({
          childSpeed: options.speed,
          sessionSpeed: getSpeedMode(sessionId),
          subagentSpeed: (options.subagent || options.parentSessionId) && typeof deps.subagentSpeed === 'function' ? deps.subagentSpeed() : undefined,
          modelSupportsFast: supportsFastTier(effectiveModel),
        })
        : 'standard'
      // #1263: normalise the hedge policy and pay the guard inputs only when it
      // is enabled. The actual race decision lives in stream-rotate, where the
      // pool and the account leases are known.
      const hedgingConfig = normalizeHedgingConfig(
        typeof deps.hedging === 'function' ? deps.hedging() : deps.hedging,
      )
      let hedgingBudgetPct = 0
      let hedgingContextTokens = 0
      if (hedgingConfig.enabled) {
        hedgingBudgetPct = typeof deps.budgetUsage === 'function' ? deps.budgetUsage(provider, sessionId) : 0
        hedgingContextTokens = detectTaskRequirements({
          messages: hydratedOptions.messages,
          tools: hydratedOptions.tools,
          maxTokens: hydratedOptions.max_tokens || hydratedOptions.maxTokens,
        }).estimatedInputTokens
      }
      // #1259: a stable immutable prefix may be reused on a warm account;
      // only the 16-hex digest leaves this call.
      const prefixAffinityConfig = typeof deps.prefixAffinity === 'function' ? deps.prefixAffinity() : deps.prefixAffinity
      const prefixHash = computePrefixHash({
        provider,
        model: effectiveModel,
        system: hydratedOptions.system || options.system || '',
        messages: hydratedOptions.messages,
        tools: hydratedOptions.tools,
        options: prefixAffinityConfig,
      })
      const streamOptions = {
        ...hydratedOptions,
        sessionId: sessionId || undefined,
        model: effectiveModel,
        lane,
        quotaLanes: quotaLanesConfig,
        prefixHash: prefixHash || undefined,
        prefixAffinity: prefixAffinityConfig,
        hedging: hedgingConfig,
        _budgetPctUsed: hedgingBudgetPct,
        _estimatedContextTokens: hedgingContextTokens,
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
      // #1260: non-interactive lanes respect the interactive quota reserve.
      if (quotaLanesConfig.enabled && lane !== 'interactive' && taskAccounts.length) {
        const gate = planLaneGate({ config: quotaLanesConfig, lane, accounts: taskAccounts, downgradeAttempted: options._laneDowngraded === true })
        decisionTrace.lane = { lane, filtered: gate.filtered }
        if (gate.accounts.length) {
          taskAccounts = gate.accounts
        } else if (gate.blocked) {
          decisionTrace.laneReserve = gate.blocked
          const outcome = { handled: false }
          yield* streamLaneFallback({
            adapter: this, options, visited, provider, effectiveModel, lane, decision: gate.blocked,
            config: quotaLanesConfig, accounts: taskAccounts, liveCfg, deps, outcome,
          })
          if (outcome.handled) return
          throw laneQuotaError(gate.blocked)
        }
      }
      if (typeof deps.checkBudget === 'function') {
        const violation = deps.checkBudget(provider, sessionId)
        if (violation && violation.exceeded) throw budgetError(violation)
      }
      // #1269: the observer only records signals for the NEXT request. It never
      // asks stream-rotate to switch models after text has been emitted.
      turnObserver = escalationManaged && smartEscalationConfig.enabled && sessionId
        ? createTurnObserver({
          sessionId,
          config: smartEscalationConfig,
          tools: hydratedOptions.tools,
          // A turn that already runs on the flagship must not enqueue another
          // escalation signal: sticky turns would otherwise burn the session
          // budget as soon as they de-escalate.
          record: !(escalation && escalation.escalate),
        })
        : null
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
          // #1267/#1268: one tracker per attempt owns the wire status, tool
          // calls and SSE tail for both the recorder and quality sentinel.
          const tracker = createAttemptTracker({ provider, account, options, opts, deps })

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

            // #1267/#1268: quality and failure recording live in the tracker.
            tracker.finalize({ outcome, finishReason, outputTokens, tps, errorCaught, ttftMs, totalMs })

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
                  lane, ...(options && options.clientId ? { clientId: String(options.clientId) } : {}),
                  ...(options && options._laneDowngraded ? { laneDowngraded: true } : {}),
                  ...(outcome === 'error' && errorCaught ? { error: errorCaught.message || String(errorCaught) } : {}),
                  ...(outcome === 'runaway' ? { reason: finishReason || (opts && opts._runawayState && opts._runawayState.reason) || 'runaway_loop_detected' } : {}),
                  ...(decisionTrace && decisionTrace.attempts && decisionTrace.attempts.length ? { decisionTrace } : {}),
                })
              } catch (err) { ignoreError("adapter.js: ignore quota capture failure", err) }
            }

            if (outcome === 'success' && account && account.ref) {
              publishFederationEvent('quota.delta', {
                accountId: accountIdForRef(account.ref),
                windowId: 'request',
                tokensDelta: (Number(inputTokens) || 0) + (Number(outputTokens) || 0) + (Number(cacheReadTokens) || 0),
                requestsDelta: 1,
              })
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
            tracker.noteResponse(url, init, res)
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
              tracker.recordHttpFailure({ errorBody: errorText, timings: { ttftMs: null, totalMs: Date.now() - t0 } })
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
                  tracker.noteChunk(chunk)
                } else if (chunk.type === 'tool-call-delta') {
                  tracker.noteChunk(chunk)
                }
              }
              yield chunk
            }
            completed = true
          } catch (err) {
            errorCaught = err
            // #1263: a hedge-lost abort is a cancellation of a duplicate, not an
            // account failure. It must not touch reliability, quarantine or
            // exhaust counters.
            const hedgeLost = isHedgeLostError(err)
            if (!hedgeLost && err && (err.code === 'QUOTA' || err.code === 'QUOTA_EXCEEDED' || err.status === 429)) {
              if (typeof deps.recordExhaust === 'function') deps.recordExhaust(account.ref)
            } else if (!hedgeLost && err && (err.status === 401 || err.status === 403 || err.code === 'TOKEN_REVOKED' || err.code === 'BROKEN')) {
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
            if (isHedgeLostError(errorCaught)) {
              // The branch lost the hedge race and was aborted; any finish
              // error it produced belongs to a discarded duplicate.
              finalizeOnce('cancel', 499)
            } else if (errorCaught || isFinishError) {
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
        if (turnObserver) turnObserver.observe(event)
        yieldedAny = true
        yield event
      }
      finishEscalationTurn(false)
      return
    } catch (err) {
      finishEscalationTurn(true, err)
      if (err && err.code === 'LANE_QUOTA_RESERVED') throw err
      // #349 & #361: opt-in cascading cross-vendor fallback with abort and cycle checks
      if (!yieldedAny && !options.signal?.aborted && isSwitchableError(err) && typeof deps.cascadingFallback === 'function') {
        try {
          // #1269: the fallback inherits the escalated model but must not run
          // the escalation bookkeeping a second time for the same user turn.
          for await (const event of deps.cascadingFallback({
            options: { ...options, model: escalation && escalation.escalate ? escalation.to : options.model, _escalationManaged: false },
            provider,
            err,
            visited,
          })) {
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