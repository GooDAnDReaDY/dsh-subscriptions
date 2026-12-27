import { errorMessage, isTrustedSettingsRequest, readBody, safeJsonHandler, writeJson } from '../http.js'

const BASE = '/dsh-subscriptions/gateway'

function parsePath(req) {
  const url = new URL(String((req && req.url) || '/'), 'http://localhost')
  return url.pathname
}

async function readPayload(req) {
  const raw = await readBody(req, 16 * 1024)
  const text = raw.toString('utf8').trim()
  if (!text) return {}
  const parsed = JSON.parse(text)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('body must be a JSON object')
  return parsed
}

export function registerGatewayRoutes(ctx, state) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/gateway/status',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'GET only' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      const gateway = state.gateway
      if (!gateway) {
        writeJson(res, 200, { ok: true, status: 'disabled', enabled: false, gateway: { enabled: false, status: 'disabled' } })
        return
      }
      const snapshot = gateway.status()
      writeJson(res, 200, {
        ok: true,
        ...snapshot,
        baseUrl: 'http://' + snapshot.host + ':' + snapshot.port + '/v1',
        gateway: snapshot,
      })
    }),
  }), 'dsh-subscriptions: /gateway/status')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/gateway/tokens',
    handler: safeJsonHandler(async (req, res) => {
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      const gateway = state.gateway
      if (!gateway) {
        writeJson(res, 503, { ok: false, error: { code: 'disabled', message: 'local gateway is not available' } })
        return
      }
      if (req.method === 'GET') {
        writeJson(res, 200, { ok: true, tokens: gateway.listTokens() })
        return
      }
      if (req.method === 'DELETE') {
        const url = new URL(String(req.url || '/'), 'http://localhost')
        const id = url.searchParams.get('id') || ''
        if (!id) {
          writeJson(res, 400, { ok: false, error: { code: 'id', message: 'token id is required' } })
          return
        }
        const revoked = gateway.revokeToken(id)
        writeJson(res, revoked ? 200 : 404, revoked
          ? { ok: true, revoked: true, id }
          : { ok: false, error: { code: 'not_found', message: 'token not found' } })
        return
      }
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'GET, POST or DELETE only' } })
        return
      }
      let payload
      try {
        payload = await readPayload(req)
      } catch (err) {
        writeJson(res, 400, { ok: false, error: { code: 'json', message: errorMessage(err, 160) } })
        return
      }
      const created = gateway.createToken(payload)
      if (!created.ok) {
        writeJson(res, 400, { ok: false, error: { code: 'TOKEN', message: created.error || 'invalid token request' } })
        return
      }
      writeJson(res, 200, { ok: true, token: created.token, record: created.record, id: created.record.id })
    }),
  }), 'dsh-subscriptions: /gateway/tokens')

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/dsh-subscriptions/gateway/tokens/',
    handler: safeJsonHandler(async (req, res) => {
      const pathname = parsePath(req)
      const rawId = pathname.slice((BASE + '/tokens/').length)
      let id = ''
      try { id = decodeURIComponent(rawId) } catch { id = '' }
      if (!id || id.includes('/')) {
        writeJson(res, 404, { ok: false, error: { code: 'not_found', message: 'unknown token route' } })
        return
      }
      if (req.method !== 'DELETE') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'DELETE only' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      const gateway = state.gateway
      if (!gateway) {
        writeJson(res, 503, { ok: false, error: { code: 'disabled', message: 'local gateway is not available' } })
        return
      }
      const revoked = gateway.revokeToken(id)
      if (!revoked) {
        writeJson(res, 404, { ok: false, error: { code: 'not_found', message: 'token not found' } })
        return
      }
      writeJson(res, 200, { ok: true, revoked: true, id })
    }),
  }), 'dsh-subscriptions: /gateway/tokens/:id')
}
