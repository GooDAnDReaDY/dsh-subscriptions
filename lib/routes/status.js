import { getLoopHealthReport } from '../loop-health.js'
import { ignoreError } from '../catch-log.js'
import { defaultConcurrencyQueue } from '../concurrency-queue.js'
import { getActiveConflicts } from '../coexistence.js'
import { buildUsageRows, buildCallRows, toCsv } from '../usage-export.js'
import { buildRouteReport } from '../route-report.js'
import { buildEnrichedCatalog } from '../models-catalog.js'
// #374: Sensitive GET routes protected by same-origin check
import { readFileSync } from 'node:fs'
import { clearAlerts } from '../alerts.js'
import { Config, plainConfig, publicConfig, restoreMaskedSecrets } from '../config-schema.js'
import { errorMessage, isTrustedSettingsRequest, queryOf, readBody, safeJsonHandler, writeJson } from '../http.js'
import { getLeaseStore } from '../account-lease.js'
import { getSessionPinStats } from '../session-pin.js'
import { getEscalationMetrics } from '../smart-escalation.js'
import { getHedgingMetrics } from '../hedged-request.js'
import { providerBreaker } from '../provider-breaker.js'
import { snapshotPool, sharedPoolState } from '../proxy-pool.js'
import { normalizeSlots } from '../accounts.js'
import { PROVIDERS, displayName, droppedCredentialRefs } from '../refs.js'
import { getVendor } from '../vendors/index.js'
import { defaultErrorBuffer } from '../error-buffer.js'
import { defaultQualitySentinel } from '../quality-sentinel.js'
import { assessHealth } from '../health-report.js'
import { probeOllama } from '../ollama-health.js'
import { defaultSnapshotStore } from '../vault-snapshots.js'
import { collectSourceChain } from './sources.js'
import { clientVersionInfo } from '../client-version-service.js'
import { registerStatusExtraRoutes } from './status-extras.js'
import { registerStatusToolRoutes } from './status-tools.js'
import { registerFlightRecorderRoutes } from './flight-recorder.js'
import { registerCacheRoutes } from './cache.js'
import { registerRouteSimulatorRoutes } from './route-simulator.js'
import { credentialStorageProtection } from '../account-master-key.js'
import { getFallbackCompactionStats } from '../fallback-compactor.js'
import { defaultResponseCache } from '../response-cache.js'
import { getPrefixAffinityStats } from '../prefix-affinity.js'
import { calculateCacheMetrics } from '../analytics.js'
import { calculateSavingsReport } from '../pricing.js'
import { laneStatusSummary } from '../priority-lanes.js'

export function registerStatusRoutes(ctx, state) {
  const {
    accountsView,
    live,
    getSettingsApi,
    describeRow,
    syncCustomVendors,
    syncAdapter,
    stripLegacySlots,
    store,
    history,
    diagnosticsReport,
    pmL = (s) => s,
  } = state

  let currentRevision = 1

  function getCurrentRevision() {
    const row = typeof describeRow === "function" ? describeRow() : null
    if (row && row.revision != null) {
      return row.revision
    }
    return currentRevision
  }

  async function configResponse() {
    const accts = await accountsView()
    return {
      ok: true,
      revision: getCurrentRevision(),
      config: publicConfig(live()),
      accounts: accts,
      // #50: lets the accounts pane explain the protection of the first save
      // before any credential exists (per-account badges cover later saves).
      credentialStorage: credentialStorageProtection(live()),
      providers: PROVIDERS.map((id) => ({ id, name: displayName(id) })),
      modelsCatalog: buildEnrichedCatalog({
        accounts: accts,
        liveConfig: live(),
        hideDeprecated: !!live().hideDeprecatedModels,
      }),
      clientVersions: clientVersionInfo({
        codex: getVendor('codex').defaults().clientVersion,
        claude: getVendor('claude').defaults().clientVersion,
      }, {
        codex: live().codexClientVersion,
        claude: live().claudeCcVersion,
      }),
      queue: (state.concurrencyQueue || defaultConcurrencyQueue).stats(),
    }
  }

  let pkgVersion = ''
  try { pkgVersion = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version || '' } catch (err) { ignoreError("status.js: ignore", err) }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/health',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'GET only' } })
        return
      }
      // #948: health exposes connection state and forces decryption per slot.
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      const logged = typeof store.loggedInProviders === 'function' ? await store.loggedInProviders().catch(() => []) : []
      const accounts = logged.map((provider) => ({ provider, configured: true }))
      const sources = await collectSourceChain(state, req.socket && req.socket.localPort, { accounts })
      const health = assessHealth({
        accounts,
        sources,
        snapshots: defaultSnapshotStore.stats(),
        webhookUrl: live().webhookUrl,
        ollama: await probeOllama(live().ollamaBaseUrl),
      })
      const gatewayStatus = state.gateway && typeof state.gateway.status === 'function' ? state.gateway.status() : null
      if (gatewayStatus) {
        health.checks.gateway = gatewayStatus.status
        if (gatewayStatus.enabled && gatewayStatus.status === 'degraded') health.status = 'degraded'
      }
      writeJson(res, 200, { ok: true, status: health.status, version: pkgVersion || 'unknown', checks: health.checks, gateway: gatewayStatus })
    }),
  }), 'dsh-subscriptions: /health')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/config',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method === 'GET') {
        if (!isTrustedSettingsRequest(req, ctx)) {
          writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
          return
        }
        writeJson(res, 200, await configResponse())
        return
      }
      if (req.method !== 'PUT') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'GET or PUT' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'settings writes are same-origin only' } })
        return
      }
      if (!getSettingsApi()) {
        writeJson(res, 503, { ok: false, error: { code: 'settings', message: 'settings not ready' } })
        return
      }
      let payload
      try { payload = JSON.parse((await readBody(req, 256 * 1024)).toString('utf8') || '{}') } catch {
        writeJson(res, 400, { ok: false, error: { code: 'json', message: 'invalid json' } })
        return
      }
      // #379: revision required and CAS conflict detection
      const rawRev = payload?.revision ?? payload?.config?.revision ?? req.headers?.['if-match']
      if (rawRev == null || (typeof rawRev === 'string' && rawRev.trim() === '')) {
        writeJson(res, 428, {
          ok: false,
          error: {
            code: 'precondition_required',
            message: 'revision is required for settings updates',
            currentRevision: getCurrentRevision(),
          },
        })
        return
      }
      const curRev = getCurrentRevision()
      let normalizedRaw = String(rawRev)
      if (normalizedRaw.startsWith('"') && normalizedRaw.endsWith('"')) {
        normalizedRaw = normalizedRaw.slice(1, -1)
      }
      if (curRev != null && String(normalizedRaw) !== String(curRev)) {
        writeJson(res, 409, {
          ok: false,
          error: {
            code: 'conflict',
            message: 'configuration has been modified concurrently',
            currentRevision: curRev,
          },
        })
        return
      }

      if (payload && typeof payload.config === 'object') payload = payload.config
      try {
        // #941: a partial document must not reset omitted fields or unlink
        // credentials. Merge over the live snapshot and only treat a slot as
        // removed when the caller sent slots and explicitly acknowledged it.
        const hadSlots = Array.isArray(payload.slots)
        const ackDrop = payload.dropCredentials === true
        const merged = { ...live(), ...payload }
        if (!hadSlots) merged.slots = live().slots
        else merged.slots = stripLegacySlots(payload.slots)
        const restored = restoreMaskedSecrets(merged, live())
        const parsed = plainConfig(Config(restored))
        const dropped = hadSlots && ackDrop ? droppedCredentialRefs(live().slots, parsed.slots) : []
        await getSettingsApi().replace(parsed, curRev)
        currentRevision++
        syncCustomVendors()
        for (const ref of dropped) {
          try { await store.clearRef(ref) } catch (err) { ignoreError("status.js: best-effort cleanup", err) }
        }
        await syncAdapter()
        writeJson(res, 200, await configResponse())
      } catch (e) {
        if (/conflict/i.test(String(e && e.message || ''))) {
          writeJson(res, 409, {
            ok: false,
            error: {
              code: 'conflict',
              message: errorMessage(e),
              currentRevision: getCurrentRevision(),
            },
          })
          return
        }
        writeJson(res, 400, { ok: false, error: { code: 'save', message: errorMessage(e) } })
      }
    }),
  }), 'dsh-subscriptions: /config')


  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/status',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method === 'DELETE') {
        if (!isTrustedSettingsRequest(req, ctx)) {
          writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
          return
        }
        clearAlerts()
        writeJson(res, 200, { ok: true })
        return
      }
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'GET or DELETE only' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      const logged = await store.loggedInProviders()
      // #66/#67: usagePercent (max across accounts) and expiresAt for the chip.
      const usage = {}
      const expires = {}
      const labels = {}
      for (const slot of normalizeSlots(live().slots)) {
        try {
          const info = await store.describeRef(slot.ref)
          if (info.usagePercent != null) {
            usage[slot.provider] = Math.max(usage[slot.provider] || 0, info.usagePercent)
          }
          // #67: subscription expiry date comes from the slot (entered in settings).
          if (slot.expiresAt) {
            expires[slot.provider] = Math.max(expires[slot.provider] || 0, slot.expiresAt)
            labels[slot.provider] = pmL(slot.label || info.label || slot.provider)
          }
        } catch (err) { ignoreError("status.js: ignore status inspection error", err) }
      }
      // #69/#72: active subscription = last successful request (newest first).
      let active = null
      const last = history.recent(1)
      if (last.length) {
        const lastRow = last[0]
        const accts = await store.listAccounts(lastRow.provider)
        const acct = accts.find((a) => a.ref === lastRow.ref) || accts[0]
        let plan = ''
        let index = acct && acct.ref ? Number(String(acct.ref).split('_').pop()) || null : null
        let status = 'ok'
        let windows = []
        try {
          const info = await store.describeRef(lastRow.ref)
          plan = info.paidTierName || ''
          if (info.validationUrl) status = 'verify'
          else if (info.cooldownUntil && info.cooldownUntil > Date.now()) status = 'cooldown'
          if (Array.isArray(info.usage)) {
            windows = info.usage
              .filter((w) => w && typeof w.usedPercent === 'number')
              .map((w) => ({ id: w.id || w.en || w.ru, label: w.en || w.ru || w.id, usedPercent: w.usedPercent }))
          }
        } catch (err) { ignoreError("status.js: ignore status inspection error", err) }
        active = {
          provider: lastRow.provider,
          index,
          model: lastRow.model || null,
          path: lastRow.path || null,
          plan,
          windows,
          usagePercent: usage[lastRow.provider] != null ? usage[lastRow.provider] : null,
          status,
          at: lastRow.ts,
        }
      }
      // #1259: provider prompt-cache telemetry (cache_read tokens + estimated savings).
      const promptCache = (() => {
        try {
          const rows = history.all()
          const cache = calculateCacheMetrics(rows)
          const savings = calculateSavingsReport(rows, normalizeSlots(live().slots))
          const all = savings && savings.timeframes ? savings.timeframes.all : null
          return {
            cacheHitRate: cache.cacheHitRate,
            savedTokens: cache.cacheReadTokens,
            savedUsd: Number(all && all.cacheSavingsCost) || 0,
            cacheReadTokens: cache.cacheReadTokens,
            cacheCreationTokens: cache.cacheCreationTokens,
          }
        } catch (err) {
          ignoreError('status.js: prompt cache summary failed', err)
          return { cacheHitRate: 0, savedTokens: 0, savedUsd: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }
        }
      })()
      writeJson(res, 200, {
        ok: true,
        loggedIn: Object.fromEntries(PROVIDERS.map((id) => [id, logged.includes(id)])),
        usagePercent: usage,
        expiresAt: expires,
        labels,
        expiryNotifyDays: live().expiryNotifyDays,
        fastMode: !!live().codexFastMode,
        composerQuota: String(live().composerQuota || 'off'),        composerQuotaDisplay: String(live().composerQuotaDisplay || 'hidden'),
        showSubsPill: Boolean(live().showSubsPill),
        sidebarQuotaDisplay: String(live().sidebarQuotaDisplay || 'off'),
        quotaWidget: String(live().quotaWidget || 'off'),
        quotaWidgetPosition: live().quotaWidgetPosition || { right: 16, bottom: 16 },
        enableToasts: live().enableToasts !== false,
        backgroundLoops: getLoopHealthReport(),
        providerIncidents: providerBreaker.snapshot(),
        pins: getSessionPinStats(),
        // #1268: per-model quality rows; values are numeric aggregates only.
        qualitySentinel: {
          enabled: defaultQualitySentinel.enabled,
          accounts: defaultQualitySentinel.snapshot({ limit: 200 }),
        },
        fallbackCompaction: getFallbackCompactionStats(),
        responseCache: defaultResponseCache.getStats(),
        prefixAffinity: getPrefixAffinityStats(),
        quotaLanes: laneStatusSummary(live().quotaLanes, typeof history.all === 'function' ? history.all() : []),
        promptCache,
        // #1263/#1269: routing intelligence visibility for the card and /metrics.
        escalations: getEscalationMetrics(),
        hedging: getHedgingMetrics(),
        proxyPool: snapshotPool(live().proxyPool, sharedPoolState()),
        proxyGeoSafeFailover: live().proxyGeoSafeFailover || null,
        federation: state.federation ? state.federation.snapshot() : null,
        gateway: state.gateway && typeof state.gateway.status === 'function' ? state.gateway.status() : null,
        leases: (() => {
          try {
            const leaseStore = getLeaseStore(live())
            return leaseStore ? leaseStore.list() : []
          } catch (err) {
            ignoreError('status.js: lease listing failed', err)
            return []
          }
        })(),
        active,
      })
    }),
  }), 'dsh-subscriptions: /status')


  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/models',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'GET only' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      const accts = await accountsView()
      writeJson(res, 200, {
        ok: true,
        models: buildEnrichedCatalog({
          accounts: accts,
          liveConfig: live(),
          hideDeprecated: !!live().hideDeprecatedModels,
        }),
      })
    }),
  }), 'dsh-subscriptions: /models')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/diagnostics',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'GET only' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      const accounts = await accountsView()
      const last = history.recent(1)[0]
      writeJson(res, 200, {
        ok: true,
        report: await diagnosticsReport(),
        conflicts: getActiveConflicts(),
        route: buildRouteReport(last, accounts),
        sources: await collectSourceChain(state, req.socket && req.socket.localPort),
        vaultSnapshots: defaultSnapshotStore.stats(),
      })
    }),
  }), 'dsh-subscriptions: /diagnostics')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/diagnostics/errors/clear',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'POST only' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      defaultErrorBuffer.clear()
      writeJson(res, 200, { ok: true, cleared: true })
    }),
  }), 'dsh-subscriptions: /diagnostics/errors/clear')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/heartbeat/run',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'POST only' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      const refreshedCount = typeof state.triggerHeartbeat === 'function' ? await state.triggerHeartbeat() : 0
      writeJson(res, 200, { ok: true, refreshed: refreshedCount })
    }),
  }), 'dsh-subscriptions: /heartbeat/run')


  // ponytail: cheap per-vendor probe; never sets cooldown, never returns tokens



  // #50: summary page /subscriptions (localhost-only).
  // #65: request and cost history (JSON).
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/history',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'GET only' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      const limit = Math.max(1, Math.min(Number(queryOf(req).get('limit') || '10'), 100))
      writeJson(res, 200, { ok: true, total: history.size(), items: history.recent(limit) })
    }),
  }), 'dsh-subscriptions: /history')

  // #687: quota snapshot and per-call ledger export for DSH quota plugins.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/usage',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'GET only' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      const q = queryOf(req)
      const type = q.get('type') === 'calls' ? 'calls' : 'accounts'
      const format = String(q.get('format') || 'json').toLowerCase()
      const now = Date.now()
      const accounts = await accountsView()
      const calls = history.recent(500)
      const rows = type === 'calls' ? buildCallRows(calls) : buildUsageRows(accounts, now)
      if (format === 'csv') {
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="dsh-subscriptions-' + type + '.csv"',
          'Cache-Control': 'no-store',
        })
        res.end(toCsv(rows))
        return
      }
      writeJson(res, 200, {
        ok: true,
        generatedAt: now,
        type,
        rows,
        summary: { accounts: Array.isArray(accounts) ? accounts.length : 0, calls: Array.isArray(calls) ? calls.length : 0 },
      })
    }),
  }), 'dsh-subscriptions: /usage')

  // Telemetry summary route for UI stat cards (requests, latency, success rate)
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/telemetry',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'GET only' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      const summary = typeof history.telemetrySummary === 'function'
        ? history.telemetrySummary()
        : { totalRequests: history.size(), requests24h: 0, successRequests: 0, errorRequests: 0, successRate: 100, avgLatencyMs: 0 }
      writeJson(res, 200, { ok: true, telemetry: summary })
    }),
  }), 'dsh-subscriptions: /telemetry')

  registerStatusExtraRoutes(ctx, state)
  registerStatusToolRoutes(ctx, state)
  registerFlightRecorderRoutes(ctx, state)
  registerCacheRoutes(ctx)
  registerRouteSimulatorRoutes(ctx, state)
}
