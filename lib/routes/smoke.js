import { errorMessage, isTrustedSettingsRequest, readBody, safeJsonHandler, writeJson } from '../http.js'
import { isSmokeProbeInFlight, runAccountSmokeProbe, runProxySmokeProbe, sanitizeProbeText } from '../account-smoke-probe.js'
import { normalizePoolEntries, maskProxyUrl } from '../proxy-pool.js'
import { parseOauthRef, isProvider } from '../refs.js'
import { parseProxyUrl } from '../proxy.js'
import { handleBillingMetaUpdate } from './roi.js'

function pathParts(req, prefix) {
  const url = new URL(String((req && req.url) || '/'), 'http://localhost')
  if (!url.pathname.startsWith(prefix)) return null
  try {
    return url.pathname.slice(prefix.length).split('/').filter(Boolean).map((part) => decodeURIComponent(part))
  } catch {
    return null
  }
}

function accountFromId(rawId) {
  const id = String(rawId || '').trim()
  if (!id || id.length > 80) return null
  const direct = parseOauthRef(id)
  if (direct && isProvider(direct.provider)) return direct
  const pieces = id.split(':')
  if (pieces.length === 2) {
    const provider = pieces[0].toLowerCase()
    const index = Number(pieces[1])
    if (isProvider(provider) && Number.isInteger(index) && index >= 1) return { provider, index }
  }
  return null
}

async function readPayload(req) {
  const raw = await readBody(req, 16 * 1024)
  const text = raw.toString('utf8').trim()
  if (!text) return {}
  const parsed = JSON.parse(text)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('body must be a JSON object')
  return parsed
}

export function registerSmokeRoutes(ctx, state) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/dsh-subscriptions/accounts/',
    handler: safeJsonHandler(async (req, res) => {
      const parts = pathParts(req, '/dsh-subscriptions/accounts/')
      if (parts && parts.length === 2 && parts[1] === 'billing-meta') {
        await handleBillingMetaUpdate(ctx, state, req, res, parts[0])
        return
      }
      if (!parts || parts.length !== 2 || parts[1] !== 'smoke-probe') {
        writeJson(res, 404, { ok: false, error: { code: 'not_found', message: 'unknown account route' } })
        return
      }
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'POST only' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      const target = accountFromId(parts[0])
      if (!target) {
        writeJson(res, 400, { ok: false, error: { code: 'INVALID_REF', message: 'invalid account id' } })
        return
      }
      let payload
      try {
        payload = await readPayload(req)
      } catch (err) {
        writeJson(res, 400, { ok: false, error: { code: 'json', message: errorMessage(err, 160) } })
        return
      }
      const ref = parts[0]
      if (isSmokeProbeInFlight(ref)) {
        writeJson(res, 409, { ok: false, ref, error: { code: 'PROBE_IN_PROGRESS', message: 'smoke probe already running for this account' } })
        return
      }
      let result
      try {
        result = await runAccountSmokeProbe({
          ref,
          provider: target.provider,
          index: target.index,
          store: state.store,
          live: state.live,
          fetchForRef: state.fetchForRef,
          includeToolCheck: payload.includeToolCheck === true,
          stepTimeoutMs: payload.timeoutMs,
        })
      } catch (err) {
        writeJson(res, 500, { ok: false, error: { code: (err && err.code) || 'PROBE_FAILED', message: sanitizeProbeText(errorMessage(err, 240)) } })
        return
      }
      if (result && result.rateLimited) {
        writeJson(res, 429, {
          ...result,
          error: { code: 'RATE_LIMITED', message: result.error && result.error.message ? result.error.message : 'smoke probe rate limited' },
        })
        return
      }
      writeJson(res, 200, result)
    }),
  }), 'dsh-subscriptions: /accounts/:id/smoke-probe')

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/dsh-subscriptions/proxies/',
    handler: safeJsonHandler(async (req, res) => {
      const parts = pathParts(req, '/dsh-subscriptions/proxies/')
      if (!parts || parts.length !== 2 || parts[1] !== 'smoke-probe') {
        writeJson(res, 404, { ok: false, error: { code: 'not_found', message: 'unknown proxy route' } })
        return
      }
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'POST only' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      const id = String(parts[0] || '').slice(0, 512)
      const liveConfig = typeof state.live === 'function' ? (state.live() || {}) : {}
      const entries = normalizePoolEntries(liveConfig.proxyPool)
      const found = entries.find((entry) => entry.id === id || entry.url === id)
      const proxyUrl = found ? found.url : id
      if (!found && !parseProxyUrl(proxyUrl)) {
        writeJson(res, 404, { ok: false, error: { code: 'not_found', message: 'proxy not found' } })
        return
      }
      let payload = {}
      try {
        payload = await readPayload(req)
      } catch (err) {
        writeJson(res, 400, { ok: false, error: { code: 'json', message: errorMessage(err, 160) } })
        return
      }
      const result = await runProxySmokeProbe({
        proxyUrl,
        proxyId: id,
        proxyFetchImpl: state.proxyFetchImpl,
        targetUrl: payload.targetUrl,
        timeoutMs: payload.timeoutMs,
      })
      writeJson(res, 200, { ...result, proxy: maskProxyUrl(proxyUrl) })
    }),
  }), 'dsh-subscriptions: /proxies/:id/smoke-probe')
}
