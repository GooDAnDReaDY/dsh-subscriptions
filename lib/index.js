import { createImageService } from './image-service.js'
import { OK_HTML } from './oauth-html.js'
import { ignoreError, ignoreErr } from './catch-log.js'
import { plainConfig } from './config-schema.js'
export { plainConfig } from './config-schema.js'
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { sanitizeSecrets } from './secret-scan.js'
import { startPendingSweep } from './oauth-pending.js'
import { pickPoolProxy, recordPoolResult, sharedPoolState } from './proxy-pool.js'
import { createFetchForRef } from './fetch-for-ref.js'
export { Config, publicConfig, Slot, defaultSlots } from './config-schema.js'
import { Config } from './config-schema.js'
import { registerRoutes } from './routes.js'
import { oauthRef, parseOauthRef, isProvider, displayName } from './refs.js'
import { getVendor, registerCustomVendor, clearCustomVendors } from './vendors/index.js'
import { generateOnce, SIZES as IMAGE_SIZES } from './images.js'
import { parseBlob } from './blob.js'
import { createVendorFromProfile, validateProfiles } from './vendor-factory.js'
import { registerVendorPack } from './vendor-pack.js'
import { checkBudget, budgetUsagePercent } from './budget-guard.js'
import { validateAdvancedConfig } from './advanced-config.js'
import { registerCustomProviderIds, registerDisplayName } from './refs.js'
import { createSubscriptionsService } from './subscriptions.js'
import { registerSubscriptionTools } from './native-tools.js'
import { detectConflicts, readProfilePluginNames, setActiveConflicts } from './coexistence.js'
import { createAccountStore, defaultAccountRef, normalizeSlots, vendorConfig } from './accounts.js'
import { resolveAccountRef } from './account-reliability.js'
import { OllamaAdapter, ollamaAlive, ollamaModels, ollamaBase } from './ollama.js'
import { NamespacedAdapter, subscriptionRoute } from './provider-routes.js'
import { createResetCreditService } from './reset-credits.js'
import { maskEmail, maskLabel } from './mask.js'
import { proxyFetch, resolveEffectiveProxy } from './proxy.js'
import { shouldBypassProxy } from './feature-helpers.js'
import { refreshClientVersions } from './client-version-service.js'
import { normalizeRpcResult, hostCompatibilityError } from './compat.js'
import { HistoryStore, resolveHistoryDir } from './history.js'
import { createDiagnosticsReport } from './diagnostics.js'
import { createAccountsView } from './accounts-view.js'
import { inspectScopes } from './scope-inspector.js'
import { createAdapterManager } from './adapter-manager.js'
import { pickAccount, poolBlockReason, isAuthError } from './rotate.js'
import { notifySessionExpired, getRecentAlerts, recordAlert, dispatchNotificationDigest, dispatchWeeklyDigest, setWebhookSecret, setWebhookAllowPrivate, setWebhookFormat } from './alerts.js'
import { isDigestDue } from './notification-scheduler.js'
import { clearSessionPins } from './session-pin.js'
import { clearEscalationState } from './smart-escalation.js'
import { clearKeyRotationCache } from './key-rotation-bridge.js'
import { clearOllamaHealthCache } from './ollama-health.js'
import { clearGrokCatalogCache } from './vendors/grok.js'
import { registerBackgroundLoops, createRedirectFor } from './background-loops.js'
import { registerCodexWebSearch } from './codex-web-search.js'
import { setCatchLogger } from './catch-log.js'
import { ConcurrencyQueue } from './concurrency-queue.js'
import { defaultQualitySentinel } from './quality-sentinel.js'
import { defaultFlightRecorder } from './flight-recorder.js'
import { defaultOtelExporter } from './otel-exporter.js'
import { LocalGateway } from './local-gateway.js'
import { PoolFederation, accountIdForRef, federationSecretFor, normalizeFederationConfig, setActiveFederation } from './pool-federation.js'
import { calculateSubscriptionRoi, emitRenewalReminders, normalizeRoiAdvisorConfig } from './subscription-roi.js'

export { getLoopHealthReport, isLoopHealthy, resetLoopHealth, safeLoop } from './loop-health.js'
export { ignoreErr, bestEffort } from './catch-log.js'
export { observeForecast, estimateForecast } from './forecast.js'
export { formatRelativeReset } from './relative-time.js'
export { resolveFallbackVendor, mapFallbackModel, DEFAULT_CASCADE_CHAINS } from './cascade.js'
export { exportVault, importVault } from './vault.js'
export { clearIgnoredErrors } from './catch-log.js'
export { resetClientVersionCache } from './client-version-service.js'
export { referenceImageRequest } from './media-reference.js'
export { modelAllowlistMode } from './models-catalog.js'
export { resetRoundRobinState } from './rotate.js'
export { isSecretLike } from './secret-scan.js'
export { resetAuthFailureStreaks } from './stream-rotate.js'
export { resolvePublicHostname } from './webhook-url.js'
export { recordAlert, getRecentAlerts, checkQuotaThresholds, notifySessionExpired } from './alerts.js'
export { calculateBurnRatePerHour, computePacingRisk } from './forecast.js'
export { needsWarmupProbe, enterProbing, resolveWarmupSuccess, resolveWarmupFailure } from './quarantine.js'
export { encodeQrMatrix, renderAsciiQr, renderSvgQr, renderSvgDataUrl, generateSshTunnelCommand, getHeadlessAuthInfo, handleHeadlessRedirect } from './headless-auth.js'
export { pushToWebdav, pullFromWebdav, pushToGist, pullFromGist, buildS3SigV4Headers, pushToS3, pullFromS3, syncVaultPush, syncVaultPull, getVaultSyncStatus, resetVaultSyncStatus } from './vault-sync.js'
import { syncVaultPush, syncVaultPull, getVaultSyncStatus } from './vault-sync.js'

export { classifyMediaFailure, shouldRetryMedia, selectMediaAccount, resolveToolPolicy, toolAllowed } from './media-policy.js'
export { providerInitials, safeProviderIconUrl, resolveProviderIcon } from './provider-icon.js'
export { refreshIsCurrent } from './account-reliability.js'
export { parseNpmVersion, createVersionCache, resolveClientVersion } from './client-version.js'

export const name = '@goodandready/dsh-subscriptions'
export const inject = ['llm', 'credentials', 'webServer', 'settings', 'tools', 'web']

const NS = 'dsh-subscriptions'

let pkgVersion = ''
try { pkgVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '' } catch (err) { ignoreError("index.js: ignore package read errors at startup", err) }
const PENDING_TTL_MS = 15 * 60 * 1000


export function apply(ctx, rawConfig) {
  const logger = typeof ctx.logger === 'function' ? ctx.logger('subscriptions') : (ctx.logger || undefined)
  setCatchLogger(logger)
  const conflicts = detectConflicts({ dependencies: readProfilePluginNames() })
  setActiveConflicts(conflicts)
  if (conflicts.length && logger && logger.warn) {
    logger.warn('[dsh-subscriptions] conflicting subscription plugins detected: ' + conflicts.join(', ') + '; keep one provider owner')
  }

  // rawConfig still holds Volatile boxes, so unwrap before validating.
  const resolveEntry = () => {
    // rawConfig still holds Volatile boxes, so unwrap before validating; Config then
    // re-creates boxes for the volatile fields, so unwrap the result as well.
    return validateAdvancedConfig(plainConfig(Config(plainConfig(rawConfig || {}))))
  }
  // #1267/#1268: runtime monitors read their policy from the live settings
  // snapshot. Configure them whenever that snapshot changes, never per request.
  let federation = null
  let gateway = null
  const applyRuntimeTunables = (cfg) => {
    defaultQualitySentinel.configure(cfg && cfg.qualitySentinel ? cfg.qualitySentinel : {})
    defaultFlightRecorder.configure(cfg && cfg.diagnostics && cfg.diagnostics.flightRecorder ? cfg.diagnostics.flightRecorder : {})
    if (federation) {
      const fcfg = normalizeFederationConfig(cfg && cfg.federation)
      federation.configure(fcfg, federationSecretFor(fcfg))
    }
    defaultOtelExporter.configure(cfg && cfg.observability ? cfg.observability : {})
    if (gateway) gateway.configure(cfg && cfg.localGateway ? cfg.localGateway : {})
  }
  let cachedConfig = resolveEntry()
  applyRuntimeTunables(cachedConfig)
  const live = () => {
    setWebhookSecret(cachedConfig.webhookSecret)
    setWebhookAllowPrivate(cachedConfig.webhookAllowPrivate)
    setWebhookFormat(cachedConfig.webhookFormat)
    return cachedConfig
  }

  function syncCustomVendors() {
    clearGrokCatalogCache()
    const profiles = validateProfiles(live().customVendors)
    clearCustomVendors()
    for (const profile of profiles) {
      try {
        const vendor = createVendorFromProfile(profile)
        registerCustomVendor(vendor)
        registerCustomProviderIds([profile.id])
        if (profile.displayName) registerDisplayName(profile.id, profile.displayName)
      } catch (e) {
        if (logger && logger.warn) logger.warn('[dsh-subscriptions] customVendors[' + profile.id + ']: ' + sanitizeSecrets(String(e && e.message || e)))
      }
    }
    for (const pack of (live().providerPacks || [])) {
      try {
        registerVendorPack(pack, {
          registerVendor: registerCustomVendor,
          registerProviderId: registerCustomProviderIds,
          registerDisplayName,
        })
      } catch (e) {
        if (logger && logger.warn) logger.warn('[dsh-subscriptions] providerPacks[' + (pack && pack.id) + ']: ' + sanitizeSecrets(String(e && e.message || e)))
      }
    }
  }
  syncCustomVendors()

  const syncSnapshot = (next) => {
    try {
      const fresh = next !== undefined ? validateAdvancedConfig(next) : resolveEntry()
      cachedConfig = fresh
      applyRuntimeTunables(fresh)
      clearKeyRotationCache()
      clearOllamaHealthCache()
      syncCustomVendors()
      syncAdapter().catch(ignoreErr('index.js: syncAdapter'))
      syncOllama().catch(ignoreErr('index.js: syncOllama'))
    } catch (err) { ignoreError("index.js: keep existing snapshot on error", err) }
  }

  // settings.register was removed before DSH 0.1.7-rc.2, so the scope this plugin used
  // to build from it never existed: getSettingsApi() returned null and writes only
  // touched memory. Back it with the real settings service instead, whose
  // describe()/update()/replace() are the contract both releases share.
  let settingsSvc = null

  const describeRow = () => {
    if (typeof settingsSvc?.describe !== 'function') return null
    try {
      return settingsSvc.describe().find((r) => r && r.ns === NS) || null
    } catch (err) {
      if (logger && logger.warn) logger.warn('[dsh-subscriptions] describe failed: ' + sanitizeSecrets(String(err && err.message || err)))
      return null
    }
  }

  const settingsApi = {
    get: () => live(),
    revision: () => describeRow()?.revision,
    replace: async (next, expectedRevision) => {
      const parsed = validateAdvancedConfig(plainConfig(next))
      const prevConfig = cachedConfig
      // The host settings service only accepts volatile fields in an update and
      // rejects a profile-owned field outright ("Config field X is not volatile").
      // Compare those first so the caller gets an explicit answer instead of a
      // host-level error, and send just the editable subset.
      const editable = {}
      const fields = Config.dict || {}
      if (Object.keys(fields).length) {
        for (const [key, field] of Object.entries(fields)) {
          if (field && field.meta && field.meta.volatile) {
            editable[key] = parsed[key]
            continue
          }
          if (!isDeepStrictEqual(parsed[key], prevConfig[key])) {
            throw new Error(`Config field "${key}" requires a profile edit and plugin reload`)
          }
        }
      } else {
        Object.assign(editable, parsed)
      }
      try {
        let rpc
        if (typeof settingsSvc?.update === 'function') {
          rpc = await settingsSvc.update(NS, structuredClone(editable), expectedRevision !== undefined ? expectedRevision : describeRow()?.revision)
        } else if (typeof settingsSvc?.replace === 'function') {
          rpc = await settingsSvc.replace(NS, structuredClone(editable), expectedRevision !== undefined ? expectedRevision : describeRow()?.revision)
        } else {
          throw hostCompatibilityError('settings.update/replace is missing')
        }
        const result = rpc === undefined ? { ok: true } : normalizeRpcResult(rpc)
        if (!result.ok) throw new Error('settings update was not acknowledged by the host')
        cachedConfig = validateAdvancedConfig(plainConfig(Config({ ...prevConfig, ...editable })))
        applyRuntimeTunables(cachedConfig)
        clearKeyRotationCache()
        clearOllamaHealthCache()
        syncCustomVendors()
      } catch (err) {
        cachedConfig = prevConfig
        try { syncCustomVendors() } catch (err) { ignoreError("index.js: bestEffort", err) }
        throw err
      }
      return parsed
    },
  }
  // service offers describe/update/replace with a revision, so adapt it here: the adapter
  // keeps the cached snapshot current and persists through the real service.
  const getSettingsApi = () => (settingsSvc ? settingsApi : null)

  ctx.inject(['settings'], (sctx) => {
    try {
      settingsSvc = sctx.settings || (typeof sctx.get === 'function' ? sctx.get('settings') : null) || null
      if (!settingsSvc) return
      const served = describeRow()
      if (served && served.value) {
        try { syncSnapshot(plainConfig(Config(plainConfig(served.value)))) } catch (err) { ignoreError("index.js: keep current", err) }
      }
      if (typeof sctx.effect === 'function') {
        sctx.effect(() => () => { settingsSvc = null })
      }
    } catch (err) {
      // The profile may be mounted without the settings service; the static config stays
      // authoritative and the volatile-update handler below still applies later changes.
      if (logger && logger.warn) logger.warn('[dsh-subscriptions] settings service unavailable: ' + sanitizeSecrets(String(err && err.message || err)))
    }
  })

  // #966: the queue belongs to this plugin instance, not the process, so two
  // profiles cannot reconfigure each other.
  const concurrencyQueue = new ConcurrencyQueue()
  const syncQueueConfig = () => {
    const cfg = live()
    concurrencyQueue.configure({
      maxQueueSize: Number(cfg.maxQueueSize) || 0,
      timeoutMs: Number(cfg.queueTimeoutMs) || 0,
      enabled: cfg.enableQueue !== false,
    })
  }
  syncQueueConfig()

  // The host announces configuration changes with settings/document-updated; the Loader
  // also re-announces the volatile boxes in place. Refresh the cached snapshot on both.
  const onSettingsChanged = () => {
    try {
      const row = describeRow()
      if (row && row.value) syncSnapshot(plainConfig(Config(plainConfig(row.value))))
      else syncSnapshot()
      syncQueueConfig()
      if ((live().slots || []).some((slot) => slot && (slot.provider === 'codex' || slot.provider === 'claude'))) {
        refreshClientVersions({ fetchImpl: fetch }).catch(ignoreErr('index.js: refreshClientVersions'))
      }
      reconcileSlots().catch(ignoreErr('index.js: reconcileSlots'))
    } catch (err) { ignoreError("index.js: keep existing snapshot on error", err) }
  }
  if (typeof ctx.on === 'function') {
    ctx.effect(() => {
      ctx.on('settings/document-updated', onSettingsChanged)
      ctx.on('loader/volatile-update', onSettingsChanged)
      return () => {
        ctx.off?.('settings/document-updated', onSettingsChanged)
        ctx.off?.('loader/volatile-update', onSettingsChanged)
      }
    }, 'dsh-subscriptions: settings change listener')
  }

  Promise.resolve().then(async () => {
    reconcileSlots().catch((err) => {
      if (logger && logger.warn) logger.warn('[dsh-subscriptions] reconcileSlots initial error: ' + sanitizeSecrets(String(err && err.message || err)))
    })
    const logged = await store.loggedInProviders().catch(() => [])
    if (logged.some((provider) => provider === 'codex' || provider === 'claude')) {
      refreshClientVersions({ fetchImpl: fetch }).catch(ignoreErr('index.js: refreshClientVersions'))
    }
  })

  const fetchForRef = createFetchForRef({
    live, normalizeSlots, parseOauthRef, resolveEffectiveProxy, proxyFetch,
    shouldBypassProxy, pickPoolProxy, recordPoolResult, sharedPoolState,
  })

  const redirectFor = createRedirectFor({ ctx, live, vendorConfig, getVendor })

  const store = createAccountStore({
    credentials: ctx.credentials,
    getConfig: live,
    fetchImpl: fetch,
    fetchForRef,
    onLimitNotice: (provider, ref, win, threshold) => {
      if (!live().notifyLimits) return
      const label = win.en || win.ru || win.id
      if (logger && logger.warn) logger.warn(`[dsh-subscriptions] ${provider} ${ref}: limit ${label} at ${threshold}%`)
      try {
        if (ctx.emit) ctx.emit('subscriptions.limit-notice', { provider, ref, window: win.id, usedPercent: win.usedPercent, threshold })
      } catch (emitErr) {
        ignoreError('index.js: emit limit-notice', emitErr)
      }
    },
  })
  const historyDir = resolveHistoryDir()
  const history = new HistoryStore(historyDir, 7 * 24 * 60 * 60 * 1000, 1000)
  const federationConfig = () => normalizeFederationConfig(live().federation)
  federation = new PoolFederation({
    config: federationConfig(),
    secret: federationSecretFor(federationConfig()),
    now: () => Date.now(),
    resolveAccountRef: (accountId) => {
      for (const slot of normalizeSlots(live().slots)) {
        if (accountIdForRef(slot.ref) === accountId) return slot.ref
      }
      return null
    },
    onRemoteEvent: (event) => {
      if (!event || !event.ref) return
      if (event.type === 'cooldown.set') store.rememberCooldown(event.ref, event.until, null, null, event.reason || null)
      else if (event.type === 'cooldown.clear') store.clearCooldown(event.ref)
      else if (event.type === 'quarantine.set') store.rememberQuarantine(event.ref, event.reason || 'RATE_LIMIT', event.until, 1)
      else if (event.type === 'quarantine.clear') store.releaseQuarantine(event.ref)
    },
  })
  setActiveFederation(federation)
  if (typeof ctx?.on === 'function') {
    ctx.on('dispose', () => {
      setActiveFederation(null)
      defaultOtelExporter.dispose()
      if (gateway) gateway.dispose().catch((err) => ignoreError('index.js: gateway dispose', err))
      history.dispose()
      store.dispose()
    })
  }
  const recordHistory = (entry) => history.add(entry)

  registerCodexWebSearch(ctx, { store, live, fetch, fetchForRef, vendorConfig })

  // #85: host-only reset credit service for Codex accounts.
  const resetCredits = createResetCreditService({ loadBlob: (ref) => store.loadBlob(ref) })
  function refForSlot(provider, indexOrAlias) {
    return resolveAccountRef(normalizeSlots(live().slots), provider, indexOrAlias)
  }

  function stripLegacySlots(slots) {
    return (slots || []).filter((slot) => isProvider(slot.provider))
  }

  // Local Ollama adapter and fallback
  const ollamaAdapter = new OllamaAdapter({
    baseUrl: () => ollamaBase(live()),
    fallbackModel: () => live().ollamaFallbackModel || '',
  })
  let ollamaHandle
  async function syncOllama() {
    const cfg = live()
    const alive = !!cfg.ollamaFallback && await ollamaAlive(ollamaBase(cfg), fetch)
    if (alive && !ollamaHandle) {
      try {
        if (ctx.llm && typeof ctx.llm.registerAdapter === 'function') {
          // #namespaced: keep the local provider distinct when another plugin
          // already owns the bare `ollama` route.
          const namespaced = Boolean(cfg.namespacedRoutes)
          ollamaHandle = ctx.llm.registerAdapter(
            [namespaced ? subscriptionRoute('ollama') : 'ollama'],
            namespaced ? new NamespacedAdapter(ollamaAdapter) : ollamaAdapter,
          )
        }
      } catch (err) { ignoreError("index.js: already registered elsewhere", err) }
    } else if (!alive && ollamaHandle) {
      try { ollamaHandle() } catch (err) { ignoreError("index.js: already gone", err) }
      ollamaHandle = undefined
    }
  }

  async function* ollamaFallbackStream({ options, provider, err }) {
    const cfg = live()
    // #966: an expired session or a rejected request must surface, not be
    // silently answered by a local model.
    const fallbackCodes = new Set(['RATE_LIMIT', 'QUOTA', 'QUOTA_EXCEEDED', 'EXHAUSTED', 'LANE_QUOTA_RESERVED'])
    if (err && err.code && !fallbackCodes.has(String(err.code))) throw err
    const models = await ollamaModels(ollamaBase(cfg), fetch).catch(() => [])
    if (!cfg.ollamaFallback || !models.length) throw err
    const model = cfg.ollamaFallbackModel || models[0].id
    try {
      if (ctx.emit) ctx.emit('subscriptions.ollama-fallback', { provider, model, reason: err && err.code || 'EXHAUSTED' })
    } catch (emitErr) {
      ignoreError('index.js: emit ollama-fallback', emitErr)
    }
    if (logger && logger.warn) logger.warn(`[dsh-subscriptions] ${provider}: all accounts exhausted (${err && err.code || 'EXHAUSTED'}), falling back to ollama/${model}`)
    try {
      recordHistory({
        provider: 'ollama',
        ref: 'OLLAMA_FALLBACK',
        sessionId: options && (options.sessionId || options.session_id || options.conversationId) || undefined,
        model,
        path: '/v1/chat/completions',
        method: 'POST',
        status: 200,
        kind: 'fallback',
      })
    } catch (err) { ignoreError("index.js: best-effort", err) }
    yield* ollamaAdapter.stream({ ...options, provider: 'ollama', model })
  }

  // LLM Adapter lifecycle manager
  const adapterManager = createAdapterManager({
    ctx,
    live,
    store,
    logger,
    fetch,
    fetchForRef,
    recordHistory,
    getSettingsApi,
    describeRow,
    syncCustomVendors,
    syncOllama,
    stripLegacySlots,
    ollamaFallback: ollamaFallbackStream,
    concurrencyQueue,
    checkBudget: (provider, sessionId) => checkBudget({
      entries: history.all(), provider, sessionId, budgets: live().budgets, nowMs: Date.now(),
    }),
    budgetUsage: (provider, sessionId) => budgetUsagePercent({
      entries: history.all(), provider, sessionId, budgets: live().budgets, nowMs: Date.now(),
    }),
  })
  const { syncAdapter, reconcileSlots, refreshModels, cascadeFallbackStream } = adapterManager
  adapterManager.registerAdapterLifecycle()
  gateway = new LocalGateway({ live, adapter: adapterManager.adapter, logger, history })
  gateway.configure(live().localGateway || {})

  const subscriptions = createSubscriptionsService({
    live,
    listAccounts: (provider) => store.listAccounts(provider),
    loadBlob: (ref) => store.loadBlob(ref),
    ensureFresh: (provider, blob, ref) => store.ensureFresh(provider, blob, ref),
    vendorConfig: (provider) => vendorConfig(provider, live()),
    cooldownMs: () => live().cooldownMs,
    drainBeforeReset: () => live().drainBeforeReset,
    drainSafetyPercent: () => live().drainSafetyPercent,
    switchAtRemaining: () => live().switchAtRemaining,
    rememberCooldown: (ref, until, families) => store.rememberCooldown(ref, until, families),
    rememberQuarantine: (ref, reason, until, attempts) => store.rememberQuarantine(ref, reason, until, attempts),
    recordSuccess: (ref) => store.recordSuccess(ref),
    getHealth: (ref) => store.getHealth(ref),
    recordSwitch: (ref) => store.recordSwitch(ref),
    recordExhaust: (ref) => store.recordExhaust(ref),
    recordBroken: (ref) => store.recordBroken(ref),
    setHealth: (ref, h) => store.setHealth(ref, h),
    rememberQuota: (ref, snap) => store.rememberQuota(ref, snap),
    rememberRequest: (ref) => store.rememberRequest(ref),
    getRequestCount: (ref) => store.getRequestCount(ref),
    recordHistory,
    fetchImpl: fetch,
    fetchForRef,
    ollamaFallback: ollamaFallbackStream,
    cascadingFallback: cascadeFallbackStream,
    hideDeprecatedModels: () => !!live().hideDeprecatedModels,
  })

  ctx.effect(() => ctx.provide('subscriptions', subscriptions), 'dsh-subscriptions: subscriptions service')
  ctx.effect(() => ctx.provide('subscriptionImages', createImageService({
    store,
    live,
    fetchForRef,
    parseBlob,
    pickAccount,
    defaultAccountRef,
    poolBlockReason,
    generateOnce,
    imageSizes: IMAGE_SIZES,
  })), 'dsh-subscriptions: image generation service')
  ctx.effect(() => registerSubscriptionTools(ctx, {
    subscriptions,
    images: () => ctx.subscriptionImages,
    attachments: () => (typeof ctx.get === 'function' ? ctx.get('attachments') : null),
    live,
    accountsView: () => accountsView(),
    simulationAccountsView: () => simulationAccountsView(),
  }, { enabled: live().nativeTools || process.env.DSH_SUBSCRIPTIONS_NATIVE_TOOLS === '1' }), 'dsh-subscriptions: native tools')
  ctx.effect(() => () => clearSessionPins(), 'dsh-subscriptions: session pins cleanup')
  ctx.effect(() => () => clearEscalationState(), 'dsh-subscriptions: escalation state cleanup')

  const { pending, sweepPending } = startPendingSweep(ctx, PENDING_TTL_MS)

  async function completeOAuth({ provider, index, code, state }) {
    if (!state) throw new Error('missing oauth state')
    sweepPending(Date.now())
    const row = pending.get(state)
    if (!row || !row.verifier) throw new Error('login session expired or invalid state; start Connect again')
    if (provider && row.provider !== provider) throw new Error('state provider mismatch')
    if (index !== undefined && index !== null && Number(index) !== row.index) throw new Error('state index mismatch')
    const actualProvider = row.provider
    const n = row.index
    const ref = oauthRef(actualProvider, n)
    const cfg = { ...vendorConfig(actualProvider, live()), redirectUri: row.redirectUri }
    const blob = await getVendor(actualProvider).exchangeCode(cfg, {
      verifier: row.verifier,
      challenge: row.challenge,
      state: row.state,
    }, code, fetchForRef(ref) || fetch)
    const inspection = inspectScopes(actualProvider, blob.scopes)
    blob.scopes = inspection.scopes
    blob.scopeWarning = inspection.scopeWarning || ""
    const slots = normalizeSlots(live().slots)
    const slot = slots.find((s) => s.ref === ref)
    if (slot && slot.label) blob.label = slot.label
    // #956: merge inside the serialized write queue, so a refresh that lands
    // during the exchange is not overwritten by the pre-exchange snapshot.
    try {
      await store.mutateBlob(ref, (existing) => ({ ...existing, ...blob }))
    } catch (err) {
      if (err && err.code === 'AUTH') await store.saveBlob(ref, blob)
      else throw err
    }
    store.recordSuccess(ref)
    store.clearRefreshFailure(ref)
    store.clearCooldown(ref)
    pending.delete(row.state)
    await syncAdapter()
    refreshModels().catch(ignoreErr('index.js: refreshModels'))
    if (live().vaultSyncEnabled && live().vaultSyncAutoPush) {
      syncVaultPush({ live: live(), store }).catch(ignoreErr('index.js: syncVaultPush'))
    }
    return { ref, label: pmL(blob.label || blob.email) || displayName(actualProvider) }
  }

  // Privacy masking
  const privacyOn = () => !!live().privacyMask
  const pmE = (s) => privacyOn() ? maskEmail(s) : String(s || '')
  const pmL = (s) => privacyOn() ? maskLabel(s) : String(s || '')

  const heartbeatStats = { lastRunAt: 0, proactiveRefreshCount: 0 }
  const runProactiveHeartbeat = async () => {
    heartbeatStats.lastRunAt = Date.now()
    const cfg = live()
    const ahead = Number(cfg.refreshAheadMs) || 5 * 60 * 1000
    const retryMs = Number(cfg.refreshRetryMs) || 10 * 60 * 1000
    const now = Date.now()
    let refreshed = 0
    for (const slot of normalizeSlots(cfg.slots)) {
      const ref = slot.ref
      try {
        const info = await store.describeRef(ref)
        if (!info.configured) continue
        if (info.cooldownUntil && info.cooldownUntil > now) continue
        const raw = await store.resolveRaw(ref)
        if (!raw) continue
        const blob = await store.loadBlob(ref).catch(() => null)
        if (!blob || !blob.refreshToken) continue
        if (!blob.expiresAt) continue
        if (blob.expiresAt - now > ahead) continue
        if (typeof store.shouldSkipRefresh === "function" && store.shouldSkipRefresh(ref, now, retryMs)) continue
        await store.ensureFresh(slot.provider, blob, ref).then(() => {
          refreshed++
          heartbeatStats.proactiveRefreshCount++
        }).catch((e) => {
          if (logger && logger.warn) logger.warn("[dsh-subscriptions] background refresh failed for " + ref + ": " + sanitizeSecrets(String(e && e.message || e)))
        })
      } catch (err) { ignoreError("index.js: best-effort", err) }
    }
    return refreshed
  }

  const diagnosticsReport = () => createDiagnosticsReport({ live, store, history, NS, pkgVersion, heartbeatStats, concurrencyQueue })
  const accountsView = () => createAccountsView({ live, store, fetch, pmL, pmE, history, concurrencyQueue })
  // #1262: dry-run accounts snapshot: no vendor probes, no blob writes, no alerts.
  const simulationAccountsView = () => createAccountsView({ live, store, fetch, pmL, pmE, history, concurrencyQueue, readOnly: true })

  const runRoiReminders = async () => {
    const advisor = normalizeRoiAdvisorConfig(live().roiAdvisor)
    if (!advisor.enabled) return []
    const accounts = await accountsView()
    const rows = history && typeof history.all === 'function' ? history.all() : []
    const result = calculateSubscriptionRoi({ slots: normalizeSlots(live().slots), accounts, historyRows: rows, config: advisor, nowMs: Date.now() })
    const emitted = emitRenewalReminders({
      rows: result.accounts,
      config: advisor,
      nowMs: Date.now(),
      notify: (reminder) => recordAlert({
        type: 'renewal_reminder',
        ref: reminder.ref,
        provider: reminder.provider,
        message: reminder.message,
        severity: 'warn',
      }),
    })
    return emitted.reminders
  }

  registerBackgroundLoops(ctx, {
    live,
    store,
    fetch,
    fetchForRef,
    logger,
    runProactiveHeartbeat,
    isAuthError,
    notifySessionExpired,
    getVendor,
    vendorConfig,
    syncOllama,
    getVaultSyncStatus,
    syncVaultPull,
    getSettingsApi,
    syncAdapter,
    refreshModels,
    getRecentAlerts,
    isDigestDue,
    dispatchNotificationDigest,
    history,
    dispatchWeeklyDigest,
    syncFederation: () => federation.sync(),
    runRoiReminders,
  })

  registerRoutes(ctx, {
    NS,
    live,
    describeRow,
    federation,
    gateway,
    accountsView,
    simulationAccountsView,
    getSettingsApi,
    syncCustomVendors,
    syncAdapter,
    stripLegacySlots,
    store,
    PENDING_TTL_MS,
    redirectFor,
    OK_HTML,
    refreshModels,
    history,
    refForSlot,
    resetCredits,
    diagnosticsReport,
    concurrencyQueue,
    triggerHeartbeat: runProactiveHeartbeat,
    pending,
    completeOAuth,
    fetchForRef,
    sweepPending,
    subscriptions,
    pmL,
    pmE,
  })
}
