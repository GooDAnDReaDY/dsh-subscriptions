import { ignoreErr } from '../catch-log.js'
import { normalizeSlots, vendorConfig } from '../accounts.js'
import { errorMessage, escapeHtml, fetchWithTimeout, isTrustedSettingsRequest, queryOf, readBody, safeJsonHandler, writeHtml, writeJson } from '../http.js'
import { startLoopback, closeAllLoopbacks } from '../loopback.js'
import { parseCallbackInput, requestOrigin } from '../oauth.js'
import { createPkce } from '../pkce.js'
import { displayName, isProvider, oauthRef } from '../refs.js'
import { getVendor } from '../vendors/index.js'
import { getHeadlessAuthInfo, handleHeadlessRedirect } from '../headless-auth.js'
import { syncVaultPush } from '../vault-sync.js'

export function registerOauthRoutes(ctx, state) {
  ctx.effect(() => () => closeAllLoopbacks(), 'dsh-subscriptions: oauth loopbacks cleanup')
  const {
    live,
    accountsView,
    syncAdapter,
    store,
    redirectFor,
    OK_HTML,
    refreshModels,
    pending,
    completeOAuth,
    fetchForRef,
    sweepPending,
    pmL,
  } = state


  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/oauth/start',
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
      const index = Number(q.get('index') || '1')
      if (!isProvider(provider)) {
        writeJson(res, 400, { ok: false, error: { code: 'provider', message: 'unknown provider' } })
        return
      }
      const origin = requestOrigin(req)
      const redirectUri = redirectFor(provider, `${provider}:${index}`, origin)
      sweepPending(Date.now())
      const pkce = await createPkce()
      pending.set(pkce.state, {
        provider,
        index,
        verifier: pkce.verifier,
        challenge: pkce.challenge,
        state: pkce.state,
        redirectUri,
        createdAt: Date.now(),
      })
      const cfg = { ...vendorConfig(provider, live()), redirectUri }
      let url
      try {
        url = getVendor(provider).authorizeUrl(cfg, pkce)
      } catch (err) {
        pending.delete(pkce.state)
        writeJson(res, 400, {
          ok: false,
          error: {
            code: 'missing_client_id',
            message: err.message || 'OAuth authorization configuration error',
          },
        })
        return
      }
      // #89, #1019: if redirect_uri is loopback - start a temporary catch server.
      let autoCatch = false
      if (live().autoLoopback) {
        try {
          const cb = new URL(redirectUri)
          if (cb.hostname === 'localhost' || cb.hostname === '127.0.0.1') {
            const listenPromise = new Promise((resolve, reject) => {
              let listening = false
              const handle = startLoopback({
                redirectUri,
                onListening: () => {
                  listening = true
                  resolve(handle)
                },
                onCode: async (params) => {
                  const code = params.get('code') || ''
                  const state = params.get('state') || ''
                  if (!code) throw new Error('no code')
                  await completeOAuth({ code, state })
                  return OK_HTML
                },
              })
              handle.catch((err) => {
                if (!listening) reject(err)
              })
            })
            try {
              await listenPromise
              autoCatch = true
            } catch {
              autoCatch = false
            }
          }
        } catch { autoCatch = false }
      }
      const host = (req.headers && req.headers.host) || ''
      const user = process.env.USER || process.env.USERNAME || 'user'
      const headless = getHeadlessAuthInfo({ provider, redirectUri, authUrl: url, host, user })
      writeJson(res, 200, { ok: true, url, state: pkce.state, redirectUri, autoCatch, headless })
    }),
  }), 'dsh-subscriptions: /oauth/start')


  // #90: Device-code login (headless/VPS). Codex-only: auth.openai.com mints an
  // authorization_code + code_verifier server-side; we finish with the normal
  // PKCE exchange using the device redirect URI. Device code stays server-side
  // in the pending map (same lifetime as PKCE pending rows).
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/oauth/device/start',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'POST only' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      let body
      try {
        body = JSON.parse((await readBody(req, 16 * 1024)).toString('utf8'))
      } catch {
        writeJson(res, 400, { ok: false, error: { code: 'json', message: 'invalid json' } })
        return
      }
      const provider = String(body.provider || '')
      const index = Number(body.index || 1)
      if (!isProvider(provider)) {
        writeJson(res, 400, { ok: false, error: { code: 'provider', message: 'unknown provider' } })
        return
      }
      const vendor = getVendor(provider)
      if (typeof vendor.deviceStart !== 'function') {
        writeJson(res, 400, { ok: false, error: { code: 'device', message: 'device login not supported for ' + provider } })
        return
      }
      try {
        const cfg = vendorConfig(provider, live())
        // #965: bounded device requests; a stalled provider must not pin a handler.
        const deviceFetch = (impl) => (url, init) => fetchWithTimeout(impl || fetch, url, init, { timeoutMs: 15000 })
        const start = await vendor.deviceStart(cfg, deviceFetch(fetchForRef(oauthRef(provider, index))))
        const state = 'dev-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10)
        sweepPending(Date.now())
        pending.set(state, {
          kind: 'device',
          provider,
          index,
          ref: oauthRef(provider, index),
          deviceAuthId: start.deviceAuthId,
          userCode: start.userCode,
          intervalMs: start.intervalMs,
          // AWS SSO OIDC must reuse the client registration created for the
          // device authorization; keep it only in the in-memory pending row.
          ...(start.session && typeof start.session === 'object' ? { session: start.session } : {}),
          createdAt: Date.now(),
        })
        const host = (req.headers && req.headers.host) || ''
        const user = process.env.USER || process.env.USERNAME || 'user'
        const headless = getHeadlessAuthInfo({ provider, redirectUri: '', authUrl: start.authUrl, host, user })
        if (headless.terminalQr) {
          const logMsg = '[dsh-subscriptions] Device OAuth initiated for ' + provider + ':\n' + headless.terminalQr
          if (ctx.logger && typeof ctx.logger.info === 'function') ctx.logger.info(logMsg)
          else if (typeof process !== 'undefined' && process.stdout) process.stdout.write(logMsg + '\n')
        }
        writeJson(res, 200, { ok: true, state, userCode: start.userCode, authUrl: start.authUrl, intervalMs: start.intervalMs, headless })
      } catch (e) {
        writeJson(res, 502, { ok: false, error: { code: e && e.code || 'DEVICE', message: errorMessage(e, 300) } })
      }
    }),
  }), 'dsh-subscriptions: /oauth/device/start')


  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/oauth/device/poll',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'POST only' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      let body
      try {
        body = JSON.parse((await readBody(req, 16 * 1024)).toString('utf8'))
      } catch {
        writeJson(res, 400, { ok: false, error: { code: 'json', message: 'invalid json' } })
        return
      }
      const state = String(body.state || '')
      sweepPending(Date.now())
      const row = pending.get(state)
      if (!row || row.kind !== 'device') {
        writeJson(res, 404, { ok: false, error: { code: 'expired', message: 'device login session expired; start again' } })
        return
      }
      const vendor = getVendor(row.provider)
      try {
        const cfg = vendorConfig(row.provider, live())
        const deviceFetch = (impl) => (url, init) => fetchWithTimeout(impl || fetch, url, init, { timeoutMs: 15000 })
        const out = await vendor.devicePoll(
          cfg,
          { deviceAuthId: row.deviceAuthId, userCode: row.userCode, ...(row.session || {}) },
          deviceFetch(fetchForRef(row.ref)),
        )
        if (out.status !== 'authorized') {
          writeJson(res, 200, { ok: true, status: out.status })
          return
        }
        const slots = normalizeSlots(live().slots)
        const slot = slots.find((s) => s.ref === row.ref)
        const blob = out.blob
        if (slot && slot.label) blob.label = slot.label
        if (typeof store.mutateBlob === 'function') {
          try {
            await store.mutateBlob(row.ref, (existing) => ({ ...(existing || {}), ...blob }))
          } catch (err) {
            if (err && err.code === 'AUTH') await store.saveBlob(row.ref, blob)
            else throw err
          }
        } else {
          await store.saveBlob(row.ref, blob)
        }
        // A successful re-login must clear the stale "reconnect" state, just
        // like completeOAuth does.
        if (typeof store.recordSuccess === 'function') store.recordSuccess(row.ref)
        if (typeof store.clearRefreshFailure === 'function') store.clearRefreshFailure(row.ref)
        if (typeof store.clearCooldown === 'function') store.clearCooldown(row.ref)
        pending.delete(state)
        await syncAdapter()
        refreshModels().catch(ignoreErr('routes/oauth.js: refreshModels'))
        if (live().vaultSyncEnabled && live().vaultSyncAutoPush) {
          syncVaultPush({ live: live(), store }).catch(ignoreErr('routes/oauth.js: syncVaultPush'))
        }
        writeJson(res, 200, { ok: true, status: 'authorized', ref: row.ref, label: pmL(blob.label || blob.email) || displayName(row.provider) })
      } catch (e) {
        writeJson(res, 502, { ok: false, error: { code: e && e.code || 'DEVICE', message: errorMessage(e, 300) } })
      }
    }),
  }), 'dsh-subscriptions: /oauth/device/poll')


  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/oauth/callback',
    handler: async (req, res) => {
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'GET only' } })
        return
      }
      const secFetchMode = String((req.headers && req.headers['sec-fetch-mode']) || '').toLowerCase()
      const isNavigation = secFetchMode === 'navigate'
      if (!isNavigation && !isTrustedSettingsRequest(req, ctx)) {
        writeHtml(res, 403, '<!doctype html><meta charset="utf-8"><title>Subscriptions</title><p>Forbidden: untrusted OAuth callback request.</p>')
        return
      }
      const q = queryOf(req)
      const code = q.get('code') || ''
      const state = q.get('state') || ''
      const row = pending.get(state)
      if (!code || !row) {
        writeHtml(res, 400, '<!doctype html><meta charset="utf-8"><title>Subscriptions</title><p>Login session missing. Return to Settings and paste the redirected URL.</p>')
        return
      }
      try {
        await completeOAuth({ provider: row.provider, index: row.index, code, state })
        writeHtml(res, 200, '<!doctype html><meta charset="utf-8"><title>Subscriptions</title><p>Signed in. You can close this tab and return to Settings.</p>')
      } catch (e) {
        writeHtml(res, 400, `<!doctype html><meta charset="utf-8"><title>Subscriptions</title><p>${escapeHtml(errorMessage(e))}</p>`)
      }
    },
  }), 'dsh-subscriptions: /oauth/callback')


  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/oauth/complete',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'POST only' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      let payload
      try { payload = JSON.parse((await readBody(req, 16 * 1024)).toString('utf8') || '{}') } catch {
        writeJson(res, 400, { ok: false, error: { code: 'json', message: 'invalid json' } })
        return
      }
      const parsed = parseCallbackInput(payload.url || payload.code || '')
      const provider = payload.provider
      const index = payload.index
      const code = parsed.code
      const state = parsed.state || payload.state || ''
      if (!code) {
        writeJson(res, 400, { ok: false, error: { code: 'code', message: 'paste the redirected URL or the code' } })
        return
      }
      try {
        const result = await completeOAuth({ provider, index, code, state })
        writeJson(res, 200, { ok: true, ...result, accounts: await accountsView() })
      } catch (e) {
        writeJson(res, 400, { ok: false, error: { code: 'oauth', message: errorMessage(e) } })
      }
    }),
  }), 'dsh-subscriptions: /oauth/complete')

  // #557: Headless auth info helper endpoint
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/oauth/headless-info',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'GET only' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin or loopback only' } })
        return
      }
      const q = queryOf(req)
      const provider = q.get('provider') || ''
      const redirectUri = q.get('redirectUri') || ''
      const authUrl = q.get('authUrl') || ''
      for (const [name, value] of [['redirectUri', redirectUri], ['authUrl', authUrl]]) {
        if (!value) continue
        try {
          const parsed = new URL(value)
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            writeJson(res, 400, { ok: false, error: { code: 'url', message: name + ' must use http(s)' } })
            return
          }
        } catch {
          writeJson(res, 400, { ok: false, error: { code: 'url', message: name + ' is invalid' } })
          return
        }
      }
      const host = (req.headers && req.headers.host) || ''
      const user = process.env.USER || process.env.USERNAME || 'user'
      const info = getHeadlessAuthInfo({ provider, redirectUri, authUrl, host, user })
      writeJson(res, 200, { ok: true, ...info })
    }),
  }), 'dsh-subscriptions: /oauth/headless-info')

  // #557: Headless re-auth callback redirector
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/oauth/headless-redirect',
    handler: (req, res) => {
      if (req.method !== 'GET') {
        res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('GET only')
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end('<!doctype html><meta charset="utf-8"><p>Forbidden: same-origin or loopback requests only.</p>')
        return
      }
      return handleHeadlessRedirect(req, res, { pending, completeOAuth, accountsView })
    },
  }), 'dsh-subscriptions: /oauth/headless-redirect')
}
