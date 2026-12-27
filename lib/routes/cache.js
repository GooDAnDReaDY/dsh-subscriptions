import { ignoreError } from '../catch-log.js'
import { isTrustedSettingsRequest, readBody, safeJsonHandler, writeJson } from '../http.js'
import { defaultResponseCache } from '../response-cache.js'
import { getPrefixAffinityStats } from '../prefix-affinity.js'

export function registerCacheRoutes(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/cache/stats',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'GET only' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      writeJson(res, 200, {
        ok: true,
        responseCache: defaultResponseCache.getStats(),
        prefixAffinity: getPrefixAffinityStats(),
      })
    }),
  }), 'dsh-subscriptions: /cache/stats')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/cache/clear',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'POST only' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      try { await readBody(req, 4096) } catch (err) { ignoreError('cache route: clear body', err) }
      const cleared = await defaultResponseCache.clear()
      writeJson(res, 200, { ok: true, cleared })
    }),
  }), 'dsh-subscriptions: /cache/clear')
}
