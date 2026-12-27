import { errorMessage, isTrustedSettingsRequest, readBody, safeJsonHandler, writeJson } from '../http.js'

// #1261: peer federation endpoints. Incoming events are authenticated by
// HMAC-SHA256 alone (peers have no browser Origin), never by loopback trust.
export function registerFederationRoutes(ctx, state) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/federation/events',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'POST only' } })
        return
      }
      const federation = state.federation
      if (!federation || !federation.enabled) {
        writeJson(res, 503, { ok: false, error: { code: 'disabled', message: 'federation is disabled' } })
        return
      }
      let raw
      try {
        raw = (await readBody(req, 256 * 1024)).toString('utf8')
      } catch (err) {
        writeJson(res, 413, { ok: false, error: { code: 'body', message: errorMessage(err, 200) } })
        return
      }
      const result = federation.receive({ headers: req.headers, body: raw, now: Date.now() })
      if (!result.ok) {
        const status = result.status || 401
        writeJson(res, status, {
          ok: false,
          error: { code: status === 403 ? 'forbidden' : status === 400 ? 'json' : 'unauthorized', message: result.error || 'rejected' },
        })
        return
      }
      writeJson(res, 200, { ok: true, accepted: result.accepted, nodeId: result.nodeId })
    }),
  }), 'dsh-subscriptions: /federation/events')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/federation/status',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'GET only' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      const federation = state.federation
      writeJson(res, 200, { ok: true, federation: federation ? federation.snapshot() : { enabled: false } })
    }),
  }), 'dsh-subscriptions: /federation/status')
}
