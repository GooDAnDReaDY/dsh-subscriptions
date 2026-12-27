import { ignoreError } from './catch-log.js'
import { sanitizeSecrets } from './secret-scan.js'
import { SubscriptionAdapter } from './adapter.js'
import { subscriptionRoute } from './provider-routes.js'
import { AccountRouteAdapter, accountRoute } from './account-routes.js'
import { resolveFallbackVendor, mapFallbackModel } from './cascade.js'
import { defaultAccountRef, normalizeSlots, vendorConfig } from './accounts.js'
import { PROVIDERS, isProvider, oauthRef } from './refs.js'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { getVendor } from './vendors/index.js'
import { Config, plainConfig } from './config-schema.js'
import { MODEL_CATALOG_TTL_MS, catalogSnapshotFresh } from './models-catalog.js'
import { compactForFallback, recordFallbackCompaction } from './fallback-compactor.js'
import { resolveContextWindow } from './context-window.js'
import { resolveMasterKey } from './account-master-key.js'

export function createAdapterManager({
  ctx,
  live,
  store,
  logger,
  fetch,
  fetchForRef,
  recordHistory,
  getSettingsApi,
  syncCustomVendors,
  syncOllama,
  stripLegacySlots,
  ollamaFallback,
  concurrencyQueue,
  checkBudget,
  budgetUsage,
}) {
  let handle
  let adapterDisposed = false
  let retryTimer
  let registeredByUs = new Set()

  function disposeAdapterHandle(h) {
    if (!h) return
    try {
      if (typeof h === 'function') h()
      else if (typeof h.dispose === 'function') h.dispose()
    } catch (err) {
      if (logger && logger.debug) logger.debug('[dsh-subscriptions] dispose handle error: ' + (err && err.message || err))
    }
  }

  const adapter = new SubscriptionAdapter({
    live: () => live(),
    listAccounts: (provider) => store.listAccounts(provider),
    getDynamicModels: (ref) => store.getDynamicModels(ref),
    rememberDynamicModels: (ref, models) => store.rememberDynamicModels(ref, models),
    poolEnabled: () => live().poolEnabled !== false,
    defaultAccountRef: (provider) => defaultAccountRef(live().slots, provider),
    loadBlob: (ref) => store.loadBlob(ref),
    ensureFresh: (provider, blob, ref) => store.ensureFresh(provider, blob, ref),
    vendorConfig: (provider) => vendorConfig(provider, live()),
    cooldownMs: () => live().cooldownMs,
    autoPacing: () => live().autoPacing,
    promptCacheTtlMs: () => Number(live().promptCacheTtlMinutes || 0) * 60 * 1000,
    proactiveGuard: () => Boolean(live().proactiveGuard),
    proactiveMinRemaining: () => Number(live().proactiveMinRemaining || 1),
    drainBeforeReset: () => live().drainBeforeReset,
    drainSafetyPercent: () => live().drainSafetyPercent,
    switchAtRemaining: () => live().switchAtRemaining,
    rotationStrategy: () => live().rotationStrategy,
    modelAccountRules: () => live().modelAccountRules || [],
    subagentSpeed: () => live().codexSubagentSpeed,
    rateLimitWait: () => live().rateLimitWait,
    rateLimitMaxWaitMs: () => live().rateLimitMaxWaitMs,
    enableQueue: () => live().enableQueue,
    queueTimeoutMs: () => live().queueTimeoutMs,
    maxQueueSize: () => live().maxQueueSize,
    taskRouting: () => live().taskRouting,
    smartEscalation: () => live().smartEscalation,
    hedging: () => live().hedging,
    prefixAffinity: () => live().prefixAffinity,
    quotaLanes: () => live().quotaLanes,
    responseCache: () => live().responseCache,
    masterKey: () => resolveMasterKey(live()),
    checkBudget,
    budgetUsage: typeof budgetUsage === 'function' ? budgetUsage : undefined,
    concurrencyQueue,
    enableSoftFailureSentinel: () => live().enableSoftFailureSentinel,
    rememberCooldown: (ref, until, families, models) => store.rememberCooldown(ref, until, families, models),
    rememberQuarantine: (ref, reason, until, attempts) => store.rememberQuarantine(ref, reason, until, attempts),
    getQuarantine: (ref) => store.getQuarantine(ref),
    probeWarmup: (ref, fn) => store.probeWarmup(ref, fn),
    rememberQuota: (ref, snap) => store.rememberQuota(ref, snap),
    getQuota: (ref) => store.getQuota(ref),
    refreshUsage: (provider) => store.refreshUsage(provider),
    saveBlob: (ref, blob) => store.saveBlob(ref, blob),
    alertThresholds: () => live().alertThresholds,
    webhookUrl: () => live().webhookUrl,
    rememberRequest: (ref) => store.rememberRequest(ref),
    recordSuccess: (ref) => store.recordSuccess(ref),
    recordSwitch: (ref) => store.recordSwitch(ref),
    recordExhaust: (ref) => store.recordExhaust(ref),
    recordBroken: (ref) => store.recordBroken(ref),
    recordHistory,
    fetchImpl: fetch,
    fetchForRef,
    attachments: () => (typeof ctx.get === 'function' ? ctx.get('attachments') : null),
    hideDeprecatedModels: () => Boolean(live().hideDeprecatedModels),
    cascadingFallback: (...args) => cascadeFallbackStream(...args),
    ollamaFallback: typeof ollamaFallback === 'function' ? ollamaFallback : async function* ({ err }) { yield { type: 'finish', reason: { kind: 'error', failure: { code: err?.code || 'RATE_LIMIT', message: err?.message || 'all subscription accounts exhausted' } } } },
  })

  async function* cascadeFallbackStream({ options, provider, err, visited = new Set() }) {
    const cfg = live()
    if (!cfg.cascadingFallback) throw err
    const logged = await store.loggedInProviders()
    const loggedList = Array.isArray(logged) ? logged : Object.keys(logged || {}).filter((p) => logged[p])
    const available = loggedList.filter((p) => p !== provider)
    visited.add(provider)
    let nextVendor = resolveFallbackVendor(provider, available, cfg.cascadingChain, visited, cfg.cascadingFallbackOrder)
    if (!nextVendor) throw err
    const compaction = cfg.fallbackCompaction && typeof cfg.fallbackCompaction === 'object'
      ? cfg.fallbackCompaction
      : null
    const sourceWindow = resolveContextWindow(provider, options && options.model).window
    while (nextVendor) {
      visited.add(nextVendor)
      const targetModel = mapFallbackModel(provider, options && options.model, nextVendor, cfg.modelEquivalents)
      const streamOptions = { ...options, provider: nextVendor, model: targetModel }
      if (compaction && compaction.enabled === true && Array.isArray(options && options.messages)) {
        const targetWindow = resolveContextWindow(nextVendor, targetModel).window
        if (targetWindow < sourceWindow) {
          const reserve = Number(options.maxTokens ?? options.max_tokens) || 4096
          const result = compactForFallback({
            messages: options.messages,
            tools: options.tools,
            targetMaxInputTokens: targetWindow,
            reserveOutputTokens: reserve,
            options: compaction,
          })
          if (result.applied) recordFallbackCompaction(result)
          if (!result.fits) {
            if (logger && logger.warn) {
              logger.warn('[dsh-subscriptions] ' + provider + ': fallback ' + nextVendor + '/' + targetModel + ' cannot fit the compacted context, trying the next candidate')
            }
            nextVendor = resolveFallbackVendor(provider, available, cfg.cascadingChain, visited, cfg.cascadingFallbackOrder)
            continue
          }
          if (result.applied) streamOptions.messages = result.compactedMessages
        }
      }
      if (logger && logger.warn) {
        logger.warn('[dsh-subscriptions] ' + provider + ': all accounts exhausted, cascading fallback to ' + nextVendor + '/' + targetModel)
      }
      yield* adapter.stream(streamOptions, visited)
      try {
        recordHistory({
          provider: nextVendor,
          ref: String(nextVendor).toUpperCase() + '_CASCADE_FALLBACK',
          sessionId: options && (options.sessionId || options.session_id || options.conversationId) || undefined,
          model: targetModel,
          path: '/v1/chat/completions',
          method: 'POST',
          status: 200,
          kind: 'cascade',
          decisionTrace: {
            attempts: [
              {
                attempt: 1,
                kind: 'cascade_fallback',
                fromProvider: provider,
                toProvider: nextVendor,
                model: targetModel,
                reason: 'primary_pool_exhausted',
              },
            ],
            finalOutcome: 'cascade_fallback',
            chosenRef: String(nextVendor).toUpperCase() + '_CASCADE_FALLBACK',
          },
        })
      } catch (historyErr) { ignoreError("adapter-manager.js: ignore cascade history recording error", historyErr) }
      return
    }
    throw err
  }

  // Opt-in: when another plugin already owns the bare vendor ids, register
  // `subscriptions-<vendor>` routes so both plugins can serve models.
  const accountAdapter = new AccountRouteAdapter(adapter, {
    modelsForRef: (ref) => store.getDynamicModels(ref),
    familiesForRef: (ref) => normalizeSlots(live().slots).find((slot) => slot.ref === ref)?.enabledFamilies || null,
    limitsForRef: (ref) => normalizeSlots(live().slots).find((slot) => slot.ref === ref)?.modelLimits || null,
  })
  const routed = () => Boolean(live().namespacedRoutes)
  const routeId = (provider) => (routed() ? subscriptionRoute(provider) : provider)

  async function buildRoutes(logged) {
    const desired = []
    const routes = new Map()
    if (live().accountRoutes === true) {
      for (const provider of logged) {
        const accounts = await store.listAccounts(provider).catch(() => [])
        ;(Array.isArray(accounts) ? accounts : []).forEach((account, position) => {
          const route = position === 0
            ? routeId(provider)
            : accountRoute(provider, account.index, { namespaced: routed() })
          desired.push(route)
          routes.set(route, {
            provider,
            ref: account.ref,
            label: String(account.label || account.ref || ''),
          })
        })
      }
    } else {
      for (const provider of logged) {
        const route = routeId(provider)
        desired.push(route)
        routes.set(route, { provider, ref: null, label: '' })
      }
    }
    accountAdapter.setRoutes(routes)
    return desired
  }

  async function syncAdapter() {
    if (adapterDisposed) return
    const logged = await store.loggedInProviders()
    const desired = await buildRoutes(Array.isArray(logged) ? logged : [])
    if (adapterDisposed) return
    const globalProviders = ctx.llm && typeof ctx.llm.listProviders === 'function'
      ? ctx.llm.listProviders().map((p) => p.id)
      : []
    const globalSet = new Set(globalProviders)

    const claimable = desired.filter((p) => !globalSet.has(p) || registeredByUs.has(p))
    const skipped = desired.filter((p) => globalSet.has(p) && !registeredByUs.has(p))

    if (skipped.length && logger && logger.info) {
      logger.info(`[dsh-subscriptions] syncAdapter skipping already-bound providers: ${skipped.join(', ')}`)
    }

    if (adapterDisposed) return
    const adapterFor = () => accountAdapter
    if (!handle && claimable.length) {
      if (ctx.llm && typeof ctx.llm.registerAdapter === 'function') {
        handle = ctx.llm.registerAdapter(claimable, adapterFor())
        registeredByUs = new Set(claimable)
        emitModelsUpdated(claimable)
      }
      return
    }
    if (!handle) {
      registeredByUs.clear()
      return
    }
    if (!claimable.length) {
      disposeAdapterHandle(handle)
      handle = undefined
      registeredByUs.clear()
      return
    }
    if (typeof handle.replace === 'function') {
      try {
        handle.replace(claimable)
        registeredByUs = new Set(claimable)
        emitModelsUpdated(claimable)
        return
      } catch (err) {
        if (logger && logger.warn) logger.warn('[dsh-subscriptions] handle.replace failed: ' + sanitizeSecrets(String(err && err.message || err)))
        disposeAdapterHandle(handle)
        handle = undefined
        registeredByUs.clear()
      }
    } else {
      disposeAdapterHandle(handle)
      handle = undefined
      registeredByUs.clear()
    }

    const currentGlobal = new Set((ctx.llm && typeof ctx.llm.listProviders === 'function' ? ctx.llm.listProviders() : []).map((p) => p.id))
    const reClaimable = desired.filter((p) => !currentGlobal.has(p))
    if (reClaimable.length) {
      if (ctx.llm && typeof ctx.llm.registerAdapter === 'function') {
        handle = ctx.llm.registerAdapter(reClaimable, adapterFor())
        registeredByUs = new Set(reClaimable)
        emitModelsUpdated(reClaimable)
      }
    }
  }

  async function reconcileSlots() {
    const api = getSettingsApi()
    if (!api || typeof api.replace !== 'function') return
    const creds = ctx.credentials
    if (!creds || typeof creds.describe !== 'function') return

    try {
      const existing = normalizeSlots(live().slots)
      const existingRefs = new Set(existing.map((s) => s.ref))
      const candidateProviders = PROVIDERS.filter((p) => isProvider(p))
      const candidates = []
      for (const provider of candidateProviders) {
        for (let index = 1; index <= 10; index++) {
          const ref = oauthRef(provider, index)
          if (!existingRefs.has(ref)) {
            candidates.push({ provider, index, ref })
          }
        }
      }

      const additionResults = await Promise.all(
        candidates.map(async ({ provider, index, ref }) => {
          let d
          try {
            d = await creds.describe(credentialRef(ref))
          } catch (err) {
            if (logger && logger.debug) logger.debug(`[dsh-subscriptions reconcile] describe ${ref} error: ` + (err && err.message || err))
            return null
          }
          if (d && d.configured) {
            let label = d.label || ''
            try {
              const blob = await store.loadBlob(ref).catch(() => null)
              if (blob && (blob.email || blob.label)) {
                label = blob.email || blob.label || label
              }
            } catch (loadErr) {
              if (logger && logger.debug) logger.debug(`[dsh-subscriptions reconcile] loadBlob ${ref} error: ` + (loadErr && loadErr.message || loadErr))
            }
            return { provider, index, label }
          }
          return null
        })
      )
      const additions = additionResults.filter(Boolean)

      if (!additions.length) return
      if (logger && logger.info) {
        logger.info(`[dsh-subscriptions reconcile] restoring orphaned vault slots: ${additions.map((a) => `${a.provider}#${a.index}`).join(', ')}`)
      }
      const currentSlots = Array.isArray(live().slots) ? live().slots : []
      const newSlots = [...currentSlots, ...additions]
      const parsed = plainConfig(Config({ ...live(), slots: stripLegacySlots(newSlots) }))
      await api.replace(parsed)
      syncCustomVendors()
      await syncAdapter()
      refreshModels().catch((err) => {
        if (logger && logger.debug) logger.debug('[dsh-subscriptions reconcile] refreshModels error: ' + (err && err.message || err))
      })
    } catch (e) {
      if (logger && logger.warn) {
        logger.warn('[dsh-subscriptions reconcile] failed: ' + sanitizeSecrets(String(e && e.message || e)))
      }
    }
  }

  const lastModelRefreshAt = new Map()

  async function refreshModels({ force = false } = {}) {
    const now = Date.now()
    const slots = normalizeSlots(live().slots).filter((slot) => slot.enabled !== false)
    for (const slot of slots) {
      const last = lastModelRefreshAt.get(slot.ref)
      if (!force && catalogSnapshotFresh(last, now, MODEL_CATALOG_TTL_MS)) continue
      try {
        const blob = await store.loadBlob(slot.ref).catch(() => null)
        if (!blob) continue
        const fresh = await store.ensureFresh(slot.provider, blob, slot.ref)
        const cfg = vendorConfig(slot.provider, live())
        const liveModels = await getVendor(slot.provider).listModels(fresh, cfg, fetch).catch(() => null)
        // #828: empty/broken live catalogs must not erase last-known-good.
        if (Array.isArray(liveModels) && liveModels.length) {
          if (typeof store.rememberDynamicModels === 'function') {
            store.rememberDynamicModels(slot.ref, liveModels)
          }
          lastModelRefreshAt.set(slot.ref, now)
        }
      } catch (err) { ignoreError("adapter-manager.js: keep the previous snapshot", err) }
    }
  }

  async function selfHealCoolingAccounts() {
    const providers = await store.loggedInProviders()
    for (const provider of providers) {
      const accounts = await store.listAccounts(provider).catch(() => [])
      for (const account of accounts) {
        if (!account || !account.cooldownUntil || Number(account.cooldownUntil) <= Date.now()) continue
        try {
          const blob = await store.loadBlob(account.ref)
          if (!blob) continue
          const vendor = getVendor(provider)
          const cfg = vendorConfig(provider, live())
          if (typeof vendor.check === 'function') await vendor.check(blob, cfg, fetch)
          else if (typeof vendor.listModels === 'function') await vendor.listModels(blob, cfg, fetch)
          else continue
          store.clearCooldown(account.ref)
        } catch (err) { ignoreError("adapter-manager.js: keep cooling on probe failure", err) }
      }
    }
  }

  function emitModelsUpdated(providers) {
    if (!ctx || typeof ctx.emit !== 'function') return
    for (const provider of providers || []) {
      try { ctx.emit('llm/models-updated', provider) } catch (err) { ignoreError("adapter-manager.js: emit models-updated", err) }
    }
  }

  function registerAdapterLifecycle() {
    return ctx.effect(() => {
      syncAdapter().catch((err) => {
        if (logger && logger.debug) logger.debug('[dsh-subscriptions] syncAdapter initial error: ' + (err && err.message || err))
      })
      if (syncOllama) {
        syncOllama().catch((err) => {
          if (logger && logger.debug) logger.debug('[dsh-subscriptions] syncOllama initial error: ' + (err && err.message || err))
        })
      }
      reconcileSlots().catch((err) => {
        if (logger && logger.debug) logger.debug('[dsh-subscriptions] reconcileSlots effect error: ' + (err && err.message || err))
      })

      let retries = 0
      const scheduleRetry = () => {
        if (adapterDisposed || retries >= 30) return
        retryTimer = setTimeout(retrySync, 1000)
        if (retryTimer && typeof retryTimer.unref === 'function') retryTimer.unref()
      }
      const retrySync = async () => {
        if (adapterDisposed) return
        try {
          const loggedIn = await store.loggedInProviders()
          if (!loggedIn.length) return
          const registered = ctx.llm && typeof ctx.llm.listProviders === 'function'
            ? ctx.llm.listProviders().map((p) => p.id)
            : []
          const regSet = new Set(registered)
          const pending = loggedIn.filter((p) => !regSet.has(p))
          if (pending.length === 0) return
          retries += 1
          await syncAdapter()
          if (retries < 30) {
            scheduleRetry()
          }
        } catch (err) {
          if (logger && logger.debug) logger.debug('[dsh-subscriptions] retrySync error: ' + (err && err.message || err))
          if (retries < 30) {
            scheduleRetry()
          }
        }
      }
      scheduleRetry()

      // #75: eager usage refresh at startup so the windows (5h/7d) land in the blob immediately
      const eager = async () => {
        try {
          const uniqueProviders = new Set(normalizeSlots(live().slots).map((s) => s.provider).filter(Boolean))
          for (const provider of uniqueProviders) {
            store.refreshUsage(provider).catch((err) => {
              if (logger && logger.debug) logger.debug('[dsh-subscriptions] eager usage error: ' + (err && err.message || err))
            })
          }
        } catch (err) {
          if (logger && logger.debug) logger.debug('[dsh-subscriptions] eager refresh error: ' + (err && err.message || err))
        }
      }
      eager()

      // #820: plugin network calls use a per-address connect floor.
      process.env.DSH_CONNECT_ATTEMPT_TIMEOUT_MS = String(Number(live().connectAttemptTimeoutMs) || 1500)

      // #799: refresh at startup and hourly. Per-ref snapshots younger than
      // five minutes are skipped, and failures keep last-known-good.
      refreshModels().catch((err) => {
        if (logger && logger.debug) logger.debug('[dsh-subscriptions] model refresh error: ' + (err && err.message || err))
      })
      const modelTimer = setInterval(() => {
        refreshModels().catch((err) => {
          if (logger && logger.debug) logger.debug('[dsh-subscriptions] hourly model refresh error: ' + (err && err.message || err))
        })
      }, 60 * 60 * 1000)
      if (modelTimer && typeof modelTimer.unref === 'function') modelTimer.unref()

      let selfHealTimer
      const selfHealMin = Number(live().selfHealIntervalMin) || 0
      if (selfHealMin > 0) {
        selfHealTimer = setInterval(() => {
          selfHealCoolingAccounts().catch((err) => {
            if (logger && logger.debug) logger.debug('[dsh-subscriptions] self-heal error: ' + (err && err.message || err))
          })
        }, selfHealMin * 60 * 1000)
        if (typeof selfHealTimer.unref === 'function') selfHealTimer.unref()
      }

      return () => {
        adapterDisposed = true
        if (retryTimer) clearTimeout(retryTimer)
        clearInterval(modelTimer)
        if (selfHealTimer) clearInterval(selfHealTimer)
        if (handle) {
          disposeAdapterHandle(handle)
          handle = undefined
          registeredByUs.clear()
        }
      }
    }, 'dsh-subscriptions: llm adapter')
  }

  return {
    adapter,
    syncAdapter,
    reconcileSlots,
    refreshModels,
    cascadeFallbackStream,
    registerAdapterLifecycle,
    dispose: () => {
      adapterDisposed = true
      adapter.dispose()
      if (retryTimer) clearTimeout(retryTimer)
      if (handle) {
        disposeAdapterHandle(handle)
        handle = undefined
        registeredByUs.clear()
      }
    },
  }
}
