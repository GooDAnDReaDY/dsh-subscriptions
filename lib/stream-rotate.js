import { ignoreError } from './catch-log.js'
import { inspectAccountCapabilities, normalizeCapabilitiesRequest } from './capabilities.js'
import { defaultConcurrencyQueue } from './concurrency-queue.js'
import { unpinSession, pinSession, isCacheAwareProvider } from './session-pin.js'
import { providerBreaker } from './provider-breaker.js'
import { pickAccountWithTrace, markCooldown, isSwitchableError, isRegionError, isAuthError, modelFamily, earliestRecovery } from './rotate.js'
import { putInQuarantine, REASON_RATE_LIMIT, REASON_HARD_LIMIT, REASON_REVOKED, REASON_DEGRADED } from './quarantine.js'
import { notifySessionExpired, notifyQuarantineEntered } from './alerts.js'
import { withRunawayGuard } from './runaway-guard.js'
import { defaultErrorBuffer } from './error-buffer.js'
import { withSoftFailureSentinel } from './sentinel.js'
import { resolveAccurateReset, nextCooldownMs } from './reset-clock.js'
import { leaseStoreFor } from './account-lease.js'
import { getSessionPreset } from './preset-session.js'
import { mergePresetRules } from './routing-presets.js'
import { filterBySchedule, normalizeScheduleRule } from './schedule-rules.js'
import { classifyTransportFailure, isTransportFailure, transportError } from './transport-errors.js'
import { getSpeedMode } from './speed-mode.js'
import { detectTaskRequirements } from './task-routing.js'
import { hedgeRace, hedgingGate, normalizeHedgingConfig, recordHedgeSkipped } from './hedged-request.js'
import { classifyLane, lanePriority, normalizeQuotaLanesConfig } from './priority-lanes.js'

// #966: one bare 401 is not proof of revocation; require evidence or two
// consecutive auth failures within five minutes across stream attempts.
const authFailureStreak = new Map()

// #1096: a bounded retry absorbs a single dropped packet before we conclude the
// network path is down. The account is never cooled down for either outcome.
const MAX_TRANSPORT_RETRIES = 2

export function resetAuthFailureStreaks() {
  authFailureStreak.clear()
}

export async function* streamWithRotation({
  accounts,
  nowMs = () => Date.now(),
  cooldownMs,
  switchAtRemaining,
  streamOnce,
  options,
  onCooldown,
  onDecisionTrace,
  cascadeFallback, // #349: optional cross-vendor cascading fallback generator
  offlineFallback, // #174: optional fallback generator if all accounts exhausted
  webhookUrl,
  fetchImpl = fetch,
  lookupImpl,
  concurrencyQueue = defaultConcurrencyQueue,
}) {
  const pool = (accounts || []).map((account) => ({ ...account }))
  const sessionId = options && (options.sessionId || options.session_id || options.conversationId)
  const provider = options && options.provider
  const lane = classifyLane(options)
  const quotaLanesConfig = normalizeQuotaLanesConfig(
    options && options.quotaLanes !== undefined ? options.quotaLanes : (options && options.config && options.config.quotaLanes),
  )
  let lastError = null
  const tried = new Set()
  // #1039: refs leased by another process/machine are skipped while a free
  // account exists; if every account is leased we still proceed and say so.
  const leaseStore = leaseStoreFor(options)
  const leaseBlocked = new Set()
  let leaseFallbackRecorded = false
  // #1045/#1046: session preset contributes an account rule; schedule rules
  // scope accounts to their weekly windows before any other filter runs.
  const sessionPreset = getSessionPreset(sessionId)
  const scheduleRules = options && options.scheduleRules !== undefined
    ? options.scheduleRules
    : (options && options.config && options.config.scheduleRules)
  // #1076: config rules arrive as strings ('09:00'); normalise before filtering,
  // otherwise the comparison yields NaN and the window is silently ignored.
  const normalizedRules = (Array.isArray(scheduleRules) ? scheduleRules : [])
    .map((rule) => normalizeScheduleRule(rule)).filter(Boolean)
  const scheduledPool = filterBySchedule(pool, normalizedRules, nowMs())
  // #966: queue-only failures must not consume the account's one attempt.
  const queueRetried = new Set()

  // #1263: hedging is resolved once per request. The adapter pre-computes the
  // budget and context guard inputs; direct callers get conservative defaults.
  const hedgingConfig = normalizeHedgingConfig(
    options && options.hedging !== undefined ? options.hedging : (options && options.config && options.config.hedging),
  )
  let hedgesUsed = 0
  const hedgeExplicitTarget = Boolean(options && options.onlyRef)
  let hedgeBudgetPct = Number(options && options._budgetPctUsed) || 0
  let hedgeContextTokens = Number(options && options._estimatedContextTokens) || 0
  if (hedgingConfig.enabled && !hedgeContextTokens) {
    hedgeContextTokens = detectTaskRequirements({
      messages: options && options.messages,
      tools: options && options.tools,
      maxTokens: options && (options.max_tokens || options.maxTokens),
    }).estimatedInputTokens
  }

  /**
   * Claim the speculative account for a hedge *before* the timer can use it.
   * A queue slot is only taken when it is free immediately (`maxQueueSize: 0`):
   * a hedge that has to wait is not a hedge. Every failure releases the lease
   * it already claimed and falls back to the normal single-account path.
   * @param {any} candidate
   */
  async function prepareHedgeAttempt(candidate) {
    let hedgeLease = null
    let releaseHedgeSlot = null
    const hedgeKey = String((options && options.provider) || candidate.provider || 'account')
      + '#' + (candidate.ref || candidate.id || 'default')
    if (leaseStore) {
      const claimed = leaseStore.acquire(hedgeKey)
      if (!claimed.ok) return null
      hedgeLease = claimed
    }
    const maxConcurrency = candidate.maxConcurrency !== undefined
      ? candidate.maxConcurrency
      : (options && options.accountMaxConcurrency !== undefined
        ? options.accountMaxConcurrency
        : (options && options.config && options.config.accountMaxConcurrency !== undefined
          ? options.config.accountMaxConcurrency
          : 1))
    try {
      releaseHedgeSlot = await concurrencyQueue.acquire(hedgeKey, {
        signal: options && options.signal,
        timeoutMs: 0,
        maxConcurrency,
        maxQueueSize: 0,
        enabled: true,
      })
    } catch (err) {
      ignoreError('stream-rotate.js: #1263 hedge queue acquire skipped', err)
      if (hedgeLease && typeof hedgeLease.released === 'function') hedgeLease.released()
      return null
    }
    let released = false
    return {
      account: candidate,
      released() {
        if (released) return
        released = true
        if (typeof releaseHedgeSlot === 'function') releaseHedgeSlot()
        if (hedgeLease && typeof hedgeLease.released === 'function') hedgeLease.released()
      },
    }
  }

  const decisionTrace = {
    sessionId: sessionId || undefined,
    provider: options && options.provider,
    model: options && options.model,
    attempts: [],
    finalOutcome: null,
    chosenRef: null,
    lane,
  }

  const syncTrace = (outcome, extra = {}) => {
    decisionTrace.finalOutcome = outcome
    Object.assign(decisionTrace, extra)
    if (options && options._decisionTrace) {
      Object.assign(options._decisionTrace, decisionTrace)
    }
    if (typeof onDecisionTrace === 'function') {
      try { onDecisionTrace(decisionTrace) } catch (err) { ignoreError("stream-rotate.js: ignore trace callback error", err) }
    }
  }

  while (true) {
    const availablePool = leaseBlocked.size
      ? scheduledPool.filter((candidate) => !leaseBlocked.has(candidate.ref || candidate.id))
      : scheduledPool
    const leaseFallback = availablePool.length === 0
    if (leaseFallback && !leaseFallbackRecorded) {
      leaseFallbackRecorded = true
      decisionTrace.attempts.push({
        attempt: decisionTrace.attempts.length + 1,
        kind: 'lease_all_held',
        reason: 'every account is leased by another instance',
      })
    }
    const breaker = (options && options.providerBreaker) || providerBreaker
    const breakerState = options && options.onlyRef
      ? { allowed: true, state: 'explicit_target' }
      : breaker.allow(provider, nowMs())
    // #1259: prefix affinity breaks to the next healthy account when the warm
    // one already has a queue; store.listAccounts does not carry live queue
    // depth, so attach the current per-account stats before picking.
    const qStats = concurrencyQueue && typeof concurrencyQueue.stats === 'function' ? concurrencyQueue.stats() : null
    const withQueueDepth = (list) => {
      if (!qStats || !qStats.byKey) return list
      return list.map((candidate) => {
        if (!candidate) return candidate
        const row = qStats.byKey[candidate.ref || candidate.id || 'default']
        if (!row) return candidate
        return { ...candidate, activeStreams: row.active || 0, queuedStreams: row.queued || 0 }
      })
    }
    let pickRes
    if (!breakerState.allowed) {
      decisionTrace.attempts.push({
        attempt: decisionTrace.attempts.length + 1,
        kind: 'provider_outage',
        reason: 'provider_breaker_open',
        retryAfterMs: breakerState.retryAfterMs || 0,
      })
      lastError = /** @type {Error & { code?: string, status?: number, retryAfterMs?: number, resetAt?: number }} */ (
        new Error(`provider ${provider || 'unknown'} is in a temporary outage window`)
      )
      lastError.code = 'PROVIDER_OUTAGE'
      lastError.status = 503
      lastError.retryAfterMs = breakerState.retryAfterMs || 0
      lastError.resetAt = breakerState.until || null
      pickRes = { account: null, trace: { decisionReason: 'provider_outage' } }
    } else {
      pickRes = pickAccountWithTrace(withQueueDepth(leaseFallback ? scheduledPool : availablePool), nowMs(), {
        switchAtRemaining,
        model: options && options.model,
        onlyRef: options && options.onlyRef,
        defaultRef: options && options.defaultRef,
        provider,
        modelAccountRules: mergePresetRules(sessionPreset, options && options.modelAccountRules),
        promptCacheTtlMs: options && options.promptCacheTtlMs,
        prefixHash: options && options.prefixHash,
        prefixAffinity: options && options.prefixAffinity,
        proactiveGuard: options && options.proactiveGuard,
        proactiveMinRemaining: options && options.proactiveMinRemaining,
        family: modelFamily(provider, options && options.model),
        sessionId: sessionId || undefined,
        preservePinnedOnMissing: leaseBlocked.size > 0,
        tag: options && options.tag,
        vip: options && options.vip,
        autoPacing: options && (options.autoPacing !== undefined ? options.autoPacing : (options.config && options.config.autoPacing)),
        drainBeforeReset: options && (options.drainBeforeReset !== undefined ? options.drainBeforeReset : (options.config && options.config.drainBeforeReset)),
        drainSafetyPercent: options && (options.drainSafetyPercent !== undefined ? options.drainSafetyPercent : (options.config && options.config.drainSafetyPercent)),
        rotationStrategy: options && (options.rotationStrategy !== undefined ? options.rotationStrategy : (options.config && options.config.rotationStrategy)),
      })
    }
    const account = pickRes.account

    if (!account || tried.has(account.ref || account.id)) {
      if (cascadeFallback) {
        // #349 Cascading Cross-Vendor Fallback (#517 trace)
        decisionTrace.attempts.push({
          attempt: decisionTrace.attempts.length + 1,
          kind: 'cascade_fallback',
          reason: 'primary_pool_exhausted',
          lastError: lastError ? (lastError.code || lastError.message) : null,
        })
        syncTrace('cascade_fallback')
        yield* cascadeFallback(options, lastError)
        return
      }
      if (offlineFallback) {
        // #174 Local Mock Server Offline Fallback (#517 trace)
        decisionTrace.attempts.push({
          attempt: decisionTrace.attempts.length + 1,
          kind: 'offline_fallback',
          reason: 'all_accounts_exhausted',
          lastError: lastError ? (lastError.code || lastError.message) : null,
        })
        syncTrace('offline_fallback')
        yield* offlineFallback(options, lastError)
        return
      }
      syncTrace('exhausted')
      if (lastError) {
        const wait = nextCooldownMs(pool, nowMs())
        if (wait != null && options && options.rateLimitWait !== false) {
          const maxWait = Number(options.rateLimitMaxWaitMs) || 6 * 3600 * 1000
          lastError.retryAfterMs = Math.min(wait, maxWait)
          lastError.resetAt = nowMs() + lastError.retryAfterMs
        }
        lastError.recovery = lastError.recovery || earliestRecovery(pool, nowMs())
        throw lastError
      }
      const err = /** @type {Error & { code?: string, recovery?: any, onlyRef?: string }} */ (new Error('no usable subscription account for this provider'))
      err.code = 'RATE_LIMIT'
      err.recovery = earliestRecovery(pool, nowMs())
      if (options && options.onlyRef) err.onlyRef = options.onlyRef
      throw err
    }

    const currentAttempt = {
      attempt: decisionTrace.attempts.length + 1,
      ref: account.ref || account.id,
      decisionReason: pickRes.trace.decisionReason,
      tier: pickRes.trace.tier,
      selectionMetrics: pickRes.trace.selectionMetrics,
      evaluations: pickRes.trace.evaluations,
      status: 'pending',
    }
    decisionTrace.attempts.push(currentAttempt)
    decisionTrace.chosenRef = account.ref || account.id

    // #1039: claim the account for this instance before spending its quota.
    let lease = null
    if (leaseStore && !leaseFallback) {
      const leaseKey = String((options && options.provider) || account.provider || 'account') + '#' + (account.ref || account.id || 'default')
      const claimed = leaseStore.acquire(leaseKey)
      if (!claimed.ok) {
        leaseBlocked.add(account.ref || account.id)
        currentAttempt.status = 'lease_held'
        currentAttempt.leaseHolder = claimed.holder
          ? { host: claimed.holder.host, pid: claimed.holder.pid, expiresAt: claimed.holder.expiresAt }
          : null
        continue
      }
      lease = claimed
    }

    const queueKey = account.ref || account.id || 'default'
    const queueConfig = {
      signal: options && options.signal,
      timeoutMs: options && (options.queueTimeoutMs !== undefined ? options.queueTimeoutMs : (options.config && options.config.queueTimeoutMs)),
      maxConcurrency: account.maxConcurrency !== undefined
        ? account.maxConcurrency
        : (options && options.accountMaxConcurrency !== undefined
          ? options.accountMaxConcurrency
          : (options && options.config && options.config.accountMaxConcurrency !== undefined
            ? options.config.accountMaxConcurrency
            : 1)),
      maxQueueSize: account.maxQueueSize !== undefined
        ? account.maxQueueSize
        : (options && options.maxQueueSize !== undefined
          ? options.maxQueueSize
          : (options && options.config && options.config.maxQueueSize !== undefined
            ? options.config.maxQueueSize
            : 20)),
      enabled: options && (options.enableQueue !== undefined ? options.enableQueue : (options.config && options.config.enableQueue !== undefined ? options.config.enableQueue : true)),
      priority: lanePriority(quotaLanesConfig, lane),
      agingMs: quotaLanesConfig.agingMs,
      agingBoost: quotaLanesConfig.agingBoost,
    }

    let releaseSlot = null
    try {
      releaseSlot = await concurrencyQueue.acquire(queueKey, queueConfig)
    } catch (queueErr) {
      if (queueErr && (queueErr.code === 'ABORT_ERR' || queueErr.name === 'AbortError')) {
        currentAttempt.status = 'aborted'
        currentAttempt.error = queueErr.message
        syncTrace('aborted')
        throw queueErr
      }
      currentAttempt.status = queueErr && queueErr.code === 'QUEUE_OVERFLOW' ? 'queue_overflow' : 'queue_timeout'
      currentAttempt.error = queueErr ? queueErr.message : String(queueErr)
      lastError = queueErr
      if (!queueRetried.has(queueKey)) {
        queueRetried.add(queueKey)
        continue
      }
      tried.add(queueKey)
      continue
    }
    tried.add(account.ref || account.id)

    let firstChunkDelivered = false
    let regionRetries = 0
    // #1096: bounded retries for a transport failure, per account attempt.
    let transportRetries = 0
    // #1263: the speculative account is scoped to this outer account attempt
    // and released by the finally below, whether or not the race ever start it.
    let hedgePlan = null
    let hedgeState = null

    try {
      while (true) {
      try {
        // #1263: only a request that has yielded no bytes may hedge. Every
        // quota guard is re-checked here; a refused gate records its reason in
        // the hedging metrics and leaves the single-account path untouched.
        hedgeState = null
        if (hedgePlan) {
          hedgePlan.released()
          hedgePlan = null
        }
        if (hedgingConfig.enabled && !firstChunkDelivered && hedgesUsed < hedgingConfig.maxHedgesPerRequest) {
          const gate = hedgingGate({
            config: hedgingConfig,
            accounts: hedgeExplicitTarget ? [account] : availablePool,
            primaryRef: account.ref || account.id,
            excludedRefs: [...tried, ...leaseBlocked],
            model: options && options.model,
            provider,
            nowMs: nowMs(),
            speedMode: getSpeedMode(sessionId) === 'fast' || Boolean(options && options.speed === 'fast'),
            contextTokens: hedgeContextTokens,
            budgetPctUsed: hedgeBudgetPct,
            background: Boolean(options && (options.background === true || options.lane === 'background' || options.priority === 'background')),
            hedgesUsed,
            tag: options && options.tag,
            vip: options && options.vip,
          })
          if (gate.allowed) {
            hedgePlan = await prepareHedgeAttempt(gate.candidate)
            if (!hedgePlan) recordHedgeSkipped('candidate_busy')
          }
        }
        const buildAttemptStream = (attemptAccount, attemptSignal, isPrimary, withSentinel) => {
          const runawayState = isPrimary && options && options._runawayState
            ? options._runawayState
            : { tripped: false, reason: null }
          const runawayOpts = {
            ...(options && options.runawayGuard),
            onRunaway: (reason) => {
              runawayState.tripped = true
              runawayState.reason = reason
            },
          }
          const attemptCaps = attemptAccount.capabilities || inspectAccountCapabilities(attemptAccount.provider || options?.provider, attemptAccount, attemptAccount)
          const adapted = normalizeCapabilitiesRequest(options, attemptCaps)
          const guarded = withRunawayGuard(
            streamOnce(attemptAccount, { ...adapted, signal: attemptSignal, _runawayState: runawayState }),
            runawayOpts
          )
          if (!withSentinel) return guarded
          return withSoftFailureSentinel(guarded, {
            enabled: (options?.enableSoftFailureSentinel !== false) && (options?.config?.enableSoftFailureSentinel !== false),
          })
        }
        let activeStream
        if (hedgePlan) {
          const plan = hedgePlan
          hedgeState = {}
          // The sentinel sits outside the race: its first-chunk buffer must not
          // hide a healthy primary from the hedge timer, and only the winning
          // branch should reach the user-visible soft-failure detector.
          const raced = hedgeRace({
            primary: (hedgeSignal) => buildAttemptStream(account, hedgeSignal, true, false),
            secondary: (hedgeSignal) => buildAttemptStream(plan.account, hedgeSignal, false, false),
            hedgeAfterMs: hedgingConfig.hedgeAfterMs,
            signal: options && options.signal,
            state: hedgeState,
            primaryBaselineTtftMs: Number(account.p90TtftMs || account.lastTtftMs || 0),
            onHedge: () => { hedgesUsed += 1 },
            onSecondaryReleased: () => plan.released(),
          })
          activeStream = withSoftFailureSentinel(raced, {
            enabled: (options?.enableSoftFailureSentinel !== false) && (options?.config?.enableSoftFailureSentinel !== false),
          })
        } else {
          activeStream = buildAttemptStream(account, options && options.signal, true, true)
        }
        for await (const chunk of activeStream) {
          if (chunk && (
            chunk.type === 'text-delta'
            || chunk.type === 'delta'
            || chunk.type === 'block-start'
            || chunk.type === 'reasoning-delta'
            || chunk.type === 'tool-call-delta'
            || chunk.text
            || chunk.content
          )) {
            firstChunkDelivered = true
          }
          yield chunk
        }
        const winnerAccount = hedgeState && hedgeState.winner === 'secondary' && hedgePlan ? hedgePlan.account : account
        if (hedgeState && hedgePlan) {
          currentAttempt.hedge = {
            secondaryRef: hedgePlan.account.ref || hedgePlan.account.id,
            triggered: Boolean(hedgeState.hedgeTriggered),
            winner: hedgeState.winner || null,
            savedTtftMs: Number(hedgeState.savedTtftMs) || 0,
          }
        }
        // The hedge started after `pickAccountWithTrace` pinned the primary.
        // When the secondary wins, move the session affinity to it so the next
        // turn does not start on the account that just stalled.
        if (hedgeState && hedgeState.winner === 'secondary' && hedgePlan && sessionId) {
          pinSession(sessionId, winnerAccount.ref || winnerAccount.id, {
            provider: provider || winnerAccount.provider,
            model: options && options.model,
            cacheAware: isCacheAwareProvider(winnerAccount.provider || provider),
          })
        }
        currentAttempt.status = 'success'
        breaker.observe({
          provider: provider || winnerAccount.provider,
          ref: winnerAccount.ref || winnerAccount.id,
          outcome: 'success',
        })
        authFailureStreak.delete(winnerAccount.ref || winnerAccount.id)
        syncTrace('success', { chosenRef: winnerAccount.ref || winnerAccount.id })
        return
      } catch (err) {
        lastError = err
        // #1263: when the secondary won the race and then failed mid-stream,
        // the failure belongs to the secondary account, not to the primary.
        const errorAccount = hedgeState && hedgeState.winner === 'secondary' && hedgePlan ? hedgePlan.account : account
        if (hedgeState && hedgePlan) {
          currentAttempt.hedge = {
            secondaryRef: hedgePlan.account.ref || hedgePlan.account.id,
            triggered: Boolean(hedgeState.hedgeTriggered),
            winner: hedgeState.winner || null,
            savedTtftMs: Number(hedgeState.savedTtftMs) || 0,
          }
        }
        defaultErrorBuffer.record({
          provider: options && options.provider,
          ref: errorAccount.ref || errorAccount.id,
          model: options && options.model,
          status: err && (err.status || err.statusCode),
          code: err && (err.code || err.name),
          message: err && (err.message || String(err)),
        })
        breaker.observe({
          provider: provider || errorAccount.provider,
          ref: errorAccount.ref || errorAccount.id,
          status: err && (err.status || err.statusCode),
          code: err && (err.code || err.name),
          outcome: 'error',
        })
        // If chunks were already yielded to the caller, never rotate mid-stream
        // as that would repeat or scramble generated tokens. #966: still record
        // the failure so a provider that always dies after the first chunk is
        // cooled down instead of being retried forever.
        if (firstChunkDelivered) {
          currentAttempt.status = 'stream_error'
          currentAttempt.error = err ? (err.message || String(err)) : 'stream ended with an error'
          syncTrace('stream_error', { chosenRef: errorAccount.ref || errorAccount.id })
          const cooledMid = markCooldown(errorAccount, nowMs(), Math.min(cooldownMs, 5 * 60 * 1000), modelFamily(options && options.provider, options && options.model), null, options && options.model)
          errorAccount.cooldownUntil = cooledMid.cooldownUntil
          if (cooledMid.cooldownFamilies) errorAccount.cooldownFamilies = cooledMid.cooldownFamilies
          if (cooledMid.cooldownModels) errorAccount.cooldownModels = cooledMid.cooldownModels
          if (typeof onCooldown === 'function') {
            try { onCooldown(errorAccount) } catch (cooldownErr) { ignoreError("stream-rotate.js: mid-stream cooldown persist", cooldownErr) }
          }
          // The turn is already delivered, but the next request must not be
          // sticky to an account that just failed mid-stream.
          unpinSession(sessionId, 'pinned_stream_error')
          throw err
        }

        // #1272: an exit-IP block is a proxy fault, not an account fault. The
        // fetch layer already tried same-region failover; move to the next
        // account without touching reliability/cooldown state.
        if (!firstChunkDelivered && err && err.code === 'proxy_ip_blocked') {
          currentAttempt.status = 'proxy_blocked'
          currentAttempt.error = err.message || 'proxy exit blocked'
          lastError = err
          syncTrace('proxy_blocked', { chosenRef: account.ref || account.id })
          break
        }

        // Transient region 400 error: retry same account up to 2 times before rotating (#391 / GH #9)
        if (isRegionError(err) && regionRetries < 2 && (!options || !options.signal || !options.signal.aborted)) {
          regionRetries++
          currentAttempt.regionRetries = regionRetries
          await new Promise((r) => setTimeout(r, 400 * regionRetries))
          if (options && options.signal && options.signal.aborted) throw err
          continue
        }

        // #1096: a transport failure says nothing about the account. One
        // connect-timeout used to park a healthy account for the full cooldown and
        // quarantine window, and the user was told "no usable subscription
        // account". Retry briefly on the same account, then move on without
        // spending this account's quota window.
        if (isTransportFailure(err) && !firstChunkDelivered) {
          const transport = classifyTransportFailure(err)
          if (transportRetries < MAX_TRANSPORT_RETRIES && (!options || !options.signal || !options.signal.aborted)) {
            transportRetries += 1
            currentAttempt.transportRetries = transportRetries
            currentAttempt.transportCode = transport.code
            await new Promise((r) => setTimeout(r, 300 * transportRetries))
            if (options && options.signal && options.signal.aborted) throw err
            continue
          }
          currentAttempt.status = 'transport_error'
          currentAttempt.transportCode = transport.code
          currentAttempt.error = err ? (err.message || String(err)) : 'transport failure'
          syncTrace('transport_error', { chosenRef: account.ref || account.id })
          // Deliberately no markCooldown and no quarantine: the account may be
          // perfectly healthy on a working network path.
          throw transportError(err)
        }

        // #1078: an outdated-client notice must fail immediately instead of
        // rotating through every account of the same vendor.
        if ((err && err.code === 'CLIENT_OUTDATED') || (!isSwitchableError(err) && !isAuthError(err))) {
          currentAttempt.status = 'fatal_error'
          currentAttempt.error = err ? (err.message || String(err)) : 'unknown'
          syncTrace('fatal_error')
          throw err
        }

        currentAttempt.status = 'switched'
        currentAttempt.switchError = err ? (err.code || err.status || err.message) : 'switchable'

        const accurateUntil = resolveAccurateReset(err, errorAccount, options && options.provider, nowMs())
        const isSoft = Boolean(err && (err.code === 'SOFT_FAILURE' || err.isSoftFailure))
        const isAuth = isAuthError(err)
        const status = Number(err && (err.status || err.statusCode) || 0)
        const code = String(err && err.code || '')
        const refKey = errorAccount.ref || errorAccount.id
        let revoked = false
        if (isAuth) {
          const nowAuth = nowMs()
          const prev = authFailureStreak.get(refKey)
          const count = prev && nowAuth - prev.at < 5 * 60 * 1000 ? prev.count + 1 : 1
          authFailureStreak.set(refKey, { count, at: nowAuth })
          const evidence = /invalid_grant|revoked|token_revoked|unauthorized_client/i
            .test(code + ' ' + String(err && err.message || ''))
          revoked = evidence || count >= 2
        } else {
          authFailureStreak.delete(refKey)
        }

        // Move slot to cooldown and quarantine (#172, #538)
        const effectiveCooldownMs = isSoft
          ? Math.min(cooldownMs, 5 * 60 * 1000)
          : (revoked ? 86400000 : (isAuth ? Math.min(cooldownMs, 5 * 60 * 1000) : cooldownMs))
        const cooled = markCooldown(errorAccount, nowMs(), effectiveCooldownMs, modelFamily(options && options.provider, options && options.model), accurateUntil, options && options.model)
        errorAccount.cooldownUntil = cooled.cooldownUntil
        if (cooled.cooldownFamilies) errorAccount.cooldownFamilies = cooled.cooldownFamilies
        if (cooled.cooldownModels) errorAccount.cooldownModels = cooled.cooldownModels

        const reason = isSoft
          ? REASON_DEGRADED
          : revoked
            ? REASON_REVOKED
            : (status === 403 || code === 'HARD_LIMIT' || code === 'LICENSE_REQUIRED')
              ? REASON_HARD_LIMIT
              : isAuth
                ? REASON_DEGRADED
                : REASON_RATE_LIMIT

        // #36: carry the reason out with the window. A transport failure is not
        // an account fault, so it gets its own reason instead of RATE_LIMIT.
        errorAccount.cooldownReason = (err && err.code === 'NETWORK') ? 'NETWORK' : reason
        errorAccount.cooldownTransportCode = (err && err.transportCode) || null

        if (err && err.isWarmupProbeFailure && err.warmupAccount) {
          errorAccount.quarantineUntil = err.warmupAccount.quarantineUntil
          errorAccount.quarantineReason = err.warmupAccount.quarantineReason
          errorAccount.quarantineAttempts = err.warmupAccount.quarantineAttempts
          errorAccount.status = err.warmupAccount.status
        } else {
          const quarantineMs = revoked ? 86400000 : (isAuth ? 5 * 60 * 1000 : 3600000)
          const quarantined = putInQuarantine(errorAccount, reason, nowMs(), accurateUntil || (nowMs() + quarantineMs))
          errorAccount.quarantineUntil = quarantined.quarantineUntil
          errorAccount.quarantineReason = quarantined.quarantineReason
          errorAccount.quarantineAttempts = (errorAccount.quarantineAttempts || 0) + 1
        }
        if (revoked || reason === REASON_REVOKED) {
          errorAccount.isRevoked = true
        }

        currentAttempt.quarantineReason = errorAccount.quarantineReason || reason
        currentAttempt.quarantineUntil = errorAccount.quarantineUntil
        if (accurateUntil) {
          currentAttempt.accurateReset = true
          currentAttempt.resetAt = accurateUntil
        }

        try {
          notifyQuarantineEntered({
            ref: errorAccount.ref,
            provider: options && options.provider,
            reason: errorAccount.quarantineReason || reason,
            until: errorAccount.quarantineUntil,
            webhookUrl: webhookUrl || (options && options.webhookUrl),
            fetchImpl,
            nowMs: nowMs(),
            lookupImpl,
          })
        } catch (err) { ignoreError("stream-rotate.js: fire-and-forget alert", err) }

        if (reason === REASON_REVOKED) {
          try {
            notifySessionExpired({
              ref: errorAccount.ref,
              provider: options && options.provider,
              message: err && err.message,
              webhookUrl: webhookUrl || (options && options.webhookUrl),
              fetchImpl,
              nowMs: nowMs(),
              lookupImpl,
            })
          } catch (err) { ignoreError("stream-rotate.js: fire-and-forget alert", err) }
        }

        if (onCooldown) onCooldown(errorAccount)
        // Break inner retry loop to continue to next account in outer while (true) loop
        break
      }
    }
    } finally {
      if (typeof releaseSlot === 'function') {
        releaseSlot()
      }
      if (lease && typeof lease.released === 'function') {
        lease.released()
      }
      // #1263: the speculative account is always released, including when the
      // hedge timer never fired or the winner stream failed before cleanup.
      if (hedgePlan && typeof hedgePlan.released === 'function') {
        hedgePlan.released()
      }
    }
  }
}
