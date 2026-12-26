import { readFileSync } from 'node:fs'
import { ignoreError } from '../catch-log.js'
import { isTrustedSettingsRequest, readBody, safeJsonHandler, writeJson } from '../http.js'
import { defaultFlightRecorder } from '../flight-recorder.js'

const BASE = '/dsh-subscriptions/flight-recorder'
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/

let pluginVersion = ''
try {
  pluginVersion = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version || ''
} catch (err) {
  ignoreError('flight-recorder route: package version', err)
}

function routeParts(req) {
  const url = new URL(String((req && req.url) || '/'), 'http://localhost')
  const path = url.pathname
  if (path === BASE || path === BASE + '/') return []
  if (!path.startsWith(BASE + '/')) return null
  return path.slice(BASE.length + 1).split('/').filter(Boolean)
}

function exportContext(state) {
  const live = typeof state.live === 'function' ? state.live() : {}
  return {
    pluginVersion,
    rotationStrategy: live && live.rotationStrategy,
    qualitySentinelEnabled: !(live && live.qualitySentinel && live.qualitySentinel.enabled === false),
  }
}

export function registerFlightRecorderRoutes(ctx, state) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/dsh-subscriptions/flight-recorder',
    handler: safeJsonHandler(async (req, res) => {
      const parts = routeParts(req)
      if (!parts) {
        writeJson(res, 404, { ok: false, error: { code: 'not_found', message: 'unknown flight recorder route' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }

      if (parts.length === 1 && parts[0] === 'clear') {
        if (req.method !== 'POST') {
          writeJson(res, 405, { ok: false, error: { code: 'method', message: 'POST only' } })
          return
        }
        // Drain a bounded body so a slow client cannot hold the socket open.
        try { await readBody(req, 4096) } catch (err) { ignoreError('flight-recorder route: clear body', err) }
        const cleared = defaultFlightRecorder.clear()
        writeJson(res, 200, { ok: true, cleared })
        return
      }

      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'GET only' } })
        return
      }

      if (parts.length === 0) {
        writeJson(res, 200, {
          ok: true,
          enabled: defaultFlightRecorder.enabled,
          mode: defaultFlightRecorder.mode,
          maxEntries: defaultFlightRecorder.maxEntries,
          maxBodyBytes: defaultFlightRecorder.maxBodyBytes,
          entries: defaultFlightRecorder.list(),
        })
        return
      }

      if (parts.length > 2 || !ID_RE.test(parts[0])) {
        writeJson(res, 404, { ok: false, error: { code: 'not_found', message: 'unknown flight recorder entry' } })
        return
      }
      const id = parts[0]

      if (parts.length === 1) {
        const entry = defaultFlightRecorder.get(id)
        if (!entry) {
          writeJson(res, 404, { ok: false, error: { code: 'not_found', message: 'unknown flight recorder entry' } })
          return
        }
        writeJson(res, 200, { ok: true, entry })
        return
      }

      if (parts[1] !== 'export') {
        writeJson(res, 404, { ok: false, error: { code: 'not_found', message: 'unknown flight recorder route' } })
        return
      }
      const bundle = defaultFlightRecorder.exportSanitizedBundle(id, exportContext(state))
      if (!bundle) {
        writeJson(res, 404, { ok: false, error: { code: 'not_found', message: 'unknown flight recorder entry' } })
        return
      }
      const body = JSON.stringify(bundle, null, 2)
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': 'attachment; filename="dsh-subscriptions-flight-' + id + '.json"',
        'cache-control': 'no-store',
      })
      res.end(body)
    }),
  }), 'dsh-subscriptions: /flight-recorder')
}
