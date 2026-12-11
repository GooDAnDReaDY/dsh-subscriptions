import { ignoreError } from '../catch-log.js'
import { diagnoseVendorError } from '../doctor.js'
import { REASON_MANUAL_PARK } from '../quarantine.js'
import { runDiagnosticWizard } from '../diagnostic-wizard.js'
import {
  getModelReasoningCapabilities,
  setSessionReasoning,
  getSessionReasoning,
  clearSessionReasoning,
  DEFAULT_VENDOR_EFFORTS,
  validateReasoningEffort,
} from '../reasoning-effort.js'
import { vendorConfig } from '../accounts-config.js'
import { errorMessage, isTimeoutError, isTrustedSettingsRequest, queryOf, readBody, safeJsonHandler, vendorFetch, writeJson } from '../http.js'
import { quotaSnapshot } from '../ratelimit.js'
import { calculateQuotaForecast } from '../analytics.js'
import { planQuota } from '../quota-plan.js'
import { isProvider, oauthRef } from '../refs.js'
import { getVendor } from '../vendors/index.js'

/**
 * Diagnostic and session-scoped tool routes, split out of status-extras.js
 * when it crossed the 600-line guideline (audit 2026-11-29).
 */
export function registerStatusToolRoutes(ctx, state) {
  const {
    live,
    store,
    history,
    accountsView,
    syncAdapter,
    fetchForRef,
    pmL = (s) => s,
    pmE = (s) => s,
  } = state

  // #519: Interactive Diagnostic Wizard for accounts and connectivity
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/diagnostic-wizard',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'POST only' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      let body = {}
      try { body = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8') || '{}') } catch (err) { ignoreError("status-extras.js: ignore", err) }
      const accounts = await accountsView()
      const targetAccount = accounts.find((a) => {
        if (body.ref && (a.ref === body.ref || a.id === body.ref)) return true
        if (body.provider && body.index !== undefined && a.provider === body.provider && a.index === Number(body.index)) return true
        return false
      }) || (body.provider ? { provider: body.provider, index: Number(body.index) || 1 } : (accounts[0] || {}))

      const report = await runDiagnosticWizard({
        account: targetAccount,
        store,
        live,
        includeNetwork: Boolean(body.includeNetwork),
        fetchImpl: fetch,
      })
      writeJson(res, 200, { ok: true, report })
    }),
  }), 'dsh-subscriptions: /diagnostic-wizard')

  // #505: Session-scoped reasoning effort management
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/session-reasoning',
    handler: safeJsonHandler(async (req, res) => {
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }

      const q = queryOf(req)
      if (req.method === 'GET') {
        const sessionId = q.get('sessionId') || ''
        const provider = q.get('provider') || ''
        const model = q.get('model') || ''
        const current = sessionId ? getSessionReasoning(sessionId) : null
        const caps = model ? getModelReasoningCapabilities(provider, model) : { supported: false, levels: [] }
        writeJson(res, 200, {
          ok: true,
          sessionId: sessionId || null,
          effort: (current && current.effort) || (caps.supported ? caps.defaultEffort : null),
          budgetTokens: (current && current.budgetTokens) || null,
          capabilities: caps,
          defaults: DEFAULT_VENDOR_EFFORTS,
        })
        return
      }

      if (req.method === 'POST') {
        let body = {}
        try { body = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8') || '{}') } catch (err) { ignoreError("status-extras.js: ignore", err) }
        const { sessionId, provider, model, effort, budgetTokens } = body
        if (!sessionId) {
          writeJson(res, 400, { ok: false, error: { code: 'bad_request', message: 'sessionId is required' } })
          return
        }
        const val = validateReasoningEffort(provider, model, effort)
        if (!val.valid) {
          writeJson(res, 400, { ok: false, error: { code: val.reason || 'invalid_effort', message: 'invalid reasoning effort for model' } })
          return
        }
        const result = setSessionReasoning(sessionId, { provider, model, effort, budgetTokens })
        if (!result.ok) {
          writeJson(res, 400, { ok: false, error: { code: result.error || 'validation_failed', message: 'invalid reasoning effort for model' } })
          return
        }
        writeJson(res, 200, { ok: true, sessionId, effort: effort || 'off', model: model || null })
        return
      }

      if (req.method === 'DELETE') {
        let body = {}
        try { body = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8') || '{}') } catch (err) { ignoreError("status-extras.js: ignore", err) }
        const sessionId = q.get('sessionId') || body.sessionId
        if (!sessionId) {
          writeJson(res, 400, { ok: false, error: { code: 'bad_request', message: 'sessionId is required' } })
          return
        }
        const cleared = clearSessionReasoning(sessionId)
        writeJson(res, 200, { ok: true, sessionId, cleared })
        return
      }

      writeJson(res, 405, { ok: false, error: { code: 'method', message: 'GET, POST, DELETE only' } })
    }),
  }), 'dsh-subscriptions: /session-reasoning')
  // #1094: one probe, three modes. /check, /ping and /smoke were the same
  // operation — resolve a ref, refresh the blob, call the vendor's probe, time
  // it, remember the verdict — differing only in decoration and in whether they
  // release a cooldown. Those differences were not intentional: /check cleared
  // it, /ping did not, so the same account could stay parked after a successful
  // ping. One handler with a named mode removes the choice.
  //
  //   mode=check  probe one account, return quota and what was cleared
  //   mode=ping   the latency badge; remembers the ping, no state release
  //   mode=smoke  auto-picks a connected account, records history rows
  //
  // /check, /ping and /smoke remain registered as thin adapters so existing
  // callers and tests keep working; they forward here.
  const PROBE_MODES = new Set(['check', 'ping', 'smoke'])

  async function probeAccount(req, res, mode) {
    if (req.method !== 'POST') {
      writeJson(res, 405, { ok: false, error: { code: 'method', message: 'POST only' } })
      return
    }
    if (!isTrustedSettingsRequest(req, ctx)) {
      writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
      return
    }
    let payload = {}
    try {
      payload = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8') || '{}')
    } catch {
      writeJson(res, 400, { ok: false, error: { code: 'json', message: 'invalid json' } })
      return
    }

    let provider = payload.provider || payload.vendor
    let index = payload.index || (payload.accountIndex != null ? payload.accountIndex + 1 : 1)

    // smoke is the only mode that picks an account for you.
    if (mode === 'smoke' && !provider) {
      const accounts = await accountsView()
      const connected = accounts.find((a) => a.configured)
      if (connected) {
        provider = connected.provider
        index = connected.index || 1
      }
    }

    if (!isProvider(provider)) {
      const code = mode === 'check' ? 'provider' : (mode === 'smoke' ? 'no_connected_accounts' : 'invalid_provider')
      const message = mode === 'check' ? 'unknown provider'
        : (mode === 'smoke' ? 'No connected subscription account found to test' : 'Provider required')
      writeJson(res, mode === 'check' ? 200 : 400, { ok: false, provider, error: { code, message } })
      return
    }

    const ref = oauthRef(provider, index)
    const info = await store.describeRef(ref)
    if (!info.configured) {
      // The code name is what the card renders as a hint, so it must not drift.
      const unconfigured = mode === 'ping'
        ? { code: 'not_configured', message: 'Account is not configured' }
        : { code: 'not_connected', message: mode === 'check' ? 'not connected' : 'Account is not connected' }
      writeJson(res, mode === 'check' ? 200 : 400, { ok: false, provider, index, ref, error: unconfigured })
      return
    }

    const t0 = Date.now()
    const grade = (ms) => (ms < 250 ? 'good' : (ms < 750 ? 'fair' : 'poor'))

    /** Record a failed probe and answer. Shared by both failure paths. */
    const fail = (e, code, withAccount) => {
      const latencyMs = Math.max(1, Date.now() - t0)
      // A failed probe is 'poor' regardless of how fast it failed.
      const latencyGrade = 'poor'
      if (typeof store.rememberPing === 'function') store.rememberPing(ref, { latencyMs, latencyGrade })
      const doctor = diagnoseVendorError(e, provider, withAccount)
      if (typeof store.rememberDoctorVerdict === 'function') store.rememberDoctorVerdict(ref, doctor)
      if (mode === 'smoke') history.add({ provider, ref, where: '/probe', mode, status: code === 'auth' ? 401 : 502, ms: latencyMs })
      writeJson(res, mode === 'check' ? 200 : 502, {
        ok: false, provider, index, ref, latencyMs, latencyGrade,
        ...(mode === 'check' && withAccount
          ? { email: pmE(withAccount.email), label: pmL(withAccount.label), expiresAt: withAccount.expiresAt || null, quota: info.quota || null }
          : {}),
        doctor,
        error: {
          // check answers 'auth' and 'refresh'; ping and smoke keep the generic
          // 'auth_failed' the card has always rendered.
          code: mode === 'check' ? code : 'auth_failed',
          message: errorMessage(e),
        },
      })
    }

    let blob
    try {
      blob = await store.loadBlob(ref)
    } catch (e) {
      fail(e, 'auth', null)
      return
    }
    try {
      // ping measures the stored credential; check and smoke refresh it first.
      if (mode !== 'ping') blob = await store.ensureFresh(provider, blob, ref)
    } catch (e) {
      fail(e, 'refresh', blob)
      return
    }

    const vendor = getVendor(provider)
    let capturedQuota = null
    // Every mode wraps fetch when the vendor reports quota through headers, so
    // the snapshot is remembered exactly once from the probe response.
    const probeFetch = async (url, init = {}) => {
      const doFetch = vendorFetch((typeof fetchForRef === 'function' && fetchForRef(ref)) || fetch, 15_000)
      const res2 = await doFetch(url, init)
      try {
        const snap = quotaSnapshot(provider, res2.headers, null, Date.now())
        if (snap) { capturedQuota = snap; store.rememberQuota(ref, snap) }
      } catch (err) { ignoreError('status.js: quota snapshot', err) }
      return res2
    }

    try {
      const cfg = vendorConfig(provider, live())
      if (typeof vendor.check === 'function') await vendor.check(blob, cfg, probeFetch)
      else if (typeof vendor.listModels === 'function') await vendor.listModels(blob, cfg, probeFetch)
      else if (typeof vendor.usage === 'function') await vendor.usage(blob, cfg, probeFetch)

      const latencyMs = Math.max(1, Date.now() - t0)
      const latencyGrade = grade(latencyMs)
      if (typeof store.rememberPing === 'function') store.rememberPing(ref, { latencyMs, latencyGrade })
      if (typeof store.rememberDoctorVerdict === 'function') store.rememberDoctorVerdict(ref, null)
      if (mode === 'smoke') history.add({ provider, ref, where: '/probe', mode, status: 200, ms: latencyMs })

      // Only check mode releases state: it is the explicit "is this account
      // healthy now" question, and a manual park is an operator decision.
      const cleared = []
      if (mode === 'check') {
        if (typeof store.clearCooldown === 'function' && info.cooldownUntil) {
          store.clearCooldown(ref)
          cleared.push('cooldown')
        }
        if (info.quarantineUntil && info.quarantineReason !== REASON_MANUAL_PARK
          && typeof store.releaseQuarantine === 'function') {
          store.releaseQuarantine(ref)
          cleared.push('quarantine')
        }
        if (cleared.length && typeof syncAdapter === 'function') {
          try { await syncAdapter() } catch (err) { ignoreError('status.js: syncAdapter after probe', err) }
        }
      }

      writeJson(res, 200, {
        ok: true, provider, index, ref, latencyMs, latencyGrade,
        email: pmE(blob.email), label: pmL(blob.label), expiresAt: blob.expiresAt || null,
        quota: capturedQuota || info.quota || null,
        usagePercent: info.usagePercent ?? null,
        cleared,
      })
    } catch (e) {
      const latencyMs = Math.max(1, Date.now() - t0)
      const latencyGrade = grade(latencyMs)
      if (typeof store.rememberPing === 'function') store.rememberPing(ref, { latencyMs, latencyGrade })
      const doctor = diagnoseVendorError(e, provider, blob)
      if (typeof store.rememberDoctorVerdict === 'function') store.rememberDoctorVerdict(ref, doctor)
      if (mode === 'smoke') history.add({ provider, ref, where: '/probe', mode, status: 502, ms: latencyMs })
      const isTimeout = isTimeoutError(e)
      writeJson(res, mode === 'check' ? 200 : 502, {
        ok: false, provider, index, ref, latencyMs, latencyGrade,
        ...(mode === 'check' ? { email: pmE(blob.email), label: pmL(blob.label), expiresAt: blob.expiresAt || null, quota: capturedQuota || info.quota || null, isTimeout } : {}),
        doctor,
        error: {
          code: isTimeout ? 'TIMEOUT' : (e && e.code ? e.code : 'VENDOR'),
          message: errorMessage(e, 300),
        },
      })
    }
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/probe',
    handler: safeJsonHandler(async (req, res) => {
      // The mode travels as ?mode=..., and a direct handler call in tests carries
      // it in req.url instead. Both resolve to the same value.
      const url = String((req && req.url) || '')
      const fromQuery = /[?&]mode=([a-z]+)/.exec(url)
      const mode = String((fromQuery && fromQuery[1]) || queryOf(req).get('mode') || 'check')
      if (!PROBE_MODES.has(mode)) {
        writeJson(res, 400, { ok: false, error: { code: 'mode', message: 'mode must be check, ping or smoke' } })
        return
      }
      await probeAccount(req, res, mode)
    }),
  }), 'dsh-subscriptions: /probe')

  // #1181: read-only projection for the quota planner. It uses the same
  // forecast as the dashboard, so the planner and the health matrix agree.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/quota/plan',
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
      const ref = String(q.get('ref') || '')
      if (!ref) {
        writeJson(res, 400, { ok: false, error: { code: 'ref', message: 'ref is required' } })
        return
      }
      const requestsPerDay = Math.max(0, Math.min(Number(q.get('requestsPerDay') || 0) || 0, 1_000_000))
      const tokensPerRequest = Math.max(0, Math.min(Number(q.get('tokensPerRequest') || 0) || 0, 10_000_000))
      const forecast = calculateQuotaForecast(await accountsView(), history.all())
        .find((row) => row.ref === ref)
      if (!forecast) {
        writeJson(res, 404, { ok: false, error: { code: 'forecast', message: 'no forecast for ' + ref } })
        return
      }
      writeJson(res, 200, { ok: true, plan: planQuota({ forecast, requestsPerDay, tokensPerRequest }) })
    }),
  }), 'dsh-subscriptions: /quota/plan')
}
