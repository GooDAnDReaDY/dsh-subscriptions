import { ignoreError } from '../catch-log.js'
import { INSTRUCTIONS } from '../instructions.js'
import { defaultConcurrencyQueue } from '../concurrency-queue.js'
import { calculateAnalytics } from '../analytics.js'
import { calculateSavingsReport } from '../pricing.js'
import { normalizeSlots } from '../accounts-config.js'
import { setSpeedMode, getSpeedMode, clearSpeedMode } from '../speed-mode.js'
import { getRecentAlerts } from '../alerts.js'
import { isTrustedSettingsRequest, queryOf, readBody, safeJsonHandler, writeJson } from '../http.js'
import { forecastWindows } from '../quota-windows.js'
import { buildPassport, renderPassportMarkdown, renderPassportHtml } from '../passport.js'
import { buildWeeklyReport } from '../weekly-report.js'
import { buildIncidentFeed } from '../incidents.js'
import { buildAdvisor } from '../advisor.js'

export function registerStatusExtraRoutes(ctx, state) {
  const {
    live,
    store,
    history,
    accountsView,
    pmL = (s) => s,
  } = state

  // #1041: window-aligned quota forecast - "will this window survive to reset?"
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/quota-forecast',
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
      const provider = q.get('provider') || ''
      const wantRef = q.get('ref') || ''
      const safetyFloor = Number(q.get('safetyFloor'))
      const slots = normalizeSlots(live().slots)
        .filter((slot) => (!provider || slot.provider === provider) && (!wantRef || slot.ref === wantRef))
      const accounts = []
      for (const slot of slots) {
        let quota = null
        try {
          quota = typeof store.getQuota === 'function' ? store.getQuota(slot.ref) : null
        } catch (err) { ignoreError('status-extras.js: quota snapshot read failed', err) }
        accounts.push({
          ref: slot.ref,
          provider: slot.provider,
          index: slot.index,
          windows: forecastWindows({ quota, safetyFloor: Number.isFinite(safetyFloor) ? safetyFloor : undefined }),
        })
      }
      writeJson(res, 200, { ok: true, generatedAt: Date.now(), accounts })
    }),
  }), 'dsh-subscriptions: /quota-forecast')

  // #1048: shareable subscriptions passport. Labels are masked through the
  // existing privacy helpers; tokens and proxy URLs never enter the report.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/passport',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'GET only' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      const format = String(queryOf(req).get('format') || 'md').toLowerCase()
      let rows = []
      try {
        rows = await accountsView()
      } catch (err) { ignoreError('status-extras.js: passport accounts read failed', err) }
      const report = buildPassport({
        rows: (Array.isArray(rows) ? rows : []).map((row) => ({
          provider: row.provider,
          label: pmL(row.label || row.email || ''),
          ref: row.ref,
          connected: Boolean(row.configured),
          usagePercent: row.usagePercent,
          resetAt: row.resetAt || (row.quota && row.quota.resetAt),
          cooldownUntil: row.cooldownUntil,
          monthlyCost: row.monthlyCost,
        })),
      })
      if (format === 'html') {
        res.setHeader('content-type', 'text/html; charset=utf-8')
        res.end(renderPassportHtml(report))
        return
      }
      res.setHeader('content-type', 'text/markdown; charset=utf-8')
      res.end(renderPassportMarkdown(report))
    }),
  }), 'dsh-subscriptions: /passport')

  // Live smoke ping test for active subscription providers
  // Issue #542: Latency RTT ping test endpoint
  // Issue #540: Dynamic vendor instructions API
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/instructions',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'GET only' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      writeJson(res, 200, { ok: true, instructions: INSTRUCTIONS })
    }),
  }), 'dsh-subscriptions: /instructions')


  // #351: Quota and session alerts API
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/alerts',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'GET only' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      const limit = Math.max(1, Math.min(Number(queryOf(req).get('limit') || '50'), 100))
      writeJson(res, 200, { ok: true, alerts: getRecentAlerts(limit) })
    }),
  }), 'dsh-subscriptions: /alerts')


  // #511: Detailed cache and subscription analytics endpoint
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/analytics',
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
      const analytics = typeof history.getAnalytics === 'function'
        ? history.getAnalytics(accounts)
        : calculateAnalytics(history.all(), accounts)
      writeJson(res, 200, { ok: true, analytics })
    }),
  }), 'dsh-subscriptions: /analytics')

  // #1029: Subscriptions Savings & ROI Analytics endpoint
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/analytics/savings',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'GET only' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      const slots = normalizeSlots(live().slots)
      const report = calculateSavingsReport(history.all(), slots)
      writeJson(res, 200, { ok: true, savings: report })
    }),
  }), 'dsh-subscriptions: /analytics/savings')

  // #1179/#1182: seven-day value report plus deterministic advice and the
  // incidents that produced it. One request keeps the Insights panel coherent.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/analytics/weekly',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'GET only' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      const nowMs = Date.now()
      const rows = history.all()
      const slots = normalizeSlots(live().slots)
      const daily = typeof history.dailyStats === 'function' ? history.dailyStats(7, nowMs) : []
      const weekly = buildWeeklyReport({ historyRows: rows, slots, daily, nowMs })
      const incidents = buildIncidentFeed(rows, { limit: 20, nowMs })
      const accounts = await accountsView()
      const recommendations = buildAdvisor({ accounts, weekly, incidents, nowMs })
      writeJson(res, 200, { ok: true, weekly, incidents, recommendations })
    }),
  }), 'dsh-subscriptions: /analytics/weekly')

  // #1028: Routing Decision Trace endpoint
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/routing/trace',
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
      const limit = Math.min(100, Math.max(1, parseInt(q.get('limit') || '25', 10) || 25))
      const allRows = history.all() || []
      const countsByReason = {}
      const decisions = []

      for (const row of allRows) {
        if (!row) continue
        const dt = row.decisionTrace
        const reason = (dt && dt.attempts && dt.attempts[0] && dt.attempts[0].decisionReason)
          || (row.reason)
          || (row.kind === 'smoke' ? 'health_check' : 'round_robin')
        countsByReason[reason] = (countsByReason[reason] || 0) + 1

        if (decisions.length < limit) {
          decisions.push({
            ts: row.ts || Date.now(),
            provider: row.provider || 'unknown',
            model: row.model || null,
            ref: (dt && dt.chosenRef) || row.ref || null,
            reason,
            status: row.status || 200,
            ms: row.ms || 0,
            cacheHit: Boolean(row.cacheReadTokens || (row.tokens && row.tokens.cacheRead)),
            finalOutcome: (dt && dt.finalOutcome) || (Number(row.status) < 400 ? 'success' : 'failed'),
          })
        }
      }

      writeJson(res, 200, {
        ok: true,
        trace: {
          totalTraced: allRows.length,
          countsByReason,
          recentDecisions: decisions,
        },
      })
    }),
  }), 'dsh-subscriptions: /routing/trace')

  // #518: Concurrency and request queue status
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/queue',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'GET only' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      const queueStats = (state.concurrencyQueue || defaultConcurrencyQueue).stats()
      writeJson(res, 200, { ok: true, queue: queueStats })
    }),
  }), 'dsh-subscriptions: /queue')

  // #681: per-session Codex Speed/Fast toggle.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/speed',
    handler: safeJsonHandler(async (req, res) => {
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      if (req.method === 'GET') {
        const sid = queryOf(req).get('sessionId') || 'default'
        writeJson(res, 200, {
          ok: true,
          sessionId: sid,
          mode: getSpeedMode(sid) || 'standard',
          showSpeedToggle: Boolean(live().showSpeedToggle),
        })
        return
      }
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'GET or POST only' } })
        return
      }
      let body = {}
      try { body = JSON.parse((await readBody(req, 16 * 1024)).toString('utf8') || '{}') } catch {
        writeJson(res, 400, { ok: false, error: { code: 'json', message: 'invalid json' } })
        return
      }
      const sid = String(body.sessionId || 'default').slice(0, 200)
      const mode = String(body.mode || '').toLowerCase()
      if (mode !== 'fast' && mode !== 'standard' && mode !== 'off') {
        writeJson(res, 400, { ok: false, error: { code: 'mode', message: 'mode must be fast or standard' } })
        return
      }
      if (mode === 'fast') setSpeedMode(sid, 'fast')
      else clearSpeedMode(sid)
      writeJson(res, 200, { ok: true, sessionId: sid, mode: mode === 'fast' ? 'fast' : 'standard' })
    }),
  }), 'dsh-subscriptions: /speed')
}
