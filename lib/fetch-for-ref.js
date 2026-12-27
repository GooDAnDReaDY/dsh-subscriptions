// #1077: per-account fetch factory (slot proxy -> fallback pool -> direct),
// split out of the plugin entry point.
import { ignoreError } from './catch-log.js'
import { readTextLimited } from './http-json.js'
import { classifyProxyBlock, proxyBlockedError } from './transport-errors.js'
import {
  failoverProxyForAccount,
  getStickyProxy,
  normalizeGeoSafeConfig,
  normalizePoolEntries,
  pickPoolProxy,
  pickPoolProxyForVendor,
  recordPoolResult,
  setStickyProxy,
} from './proxy-pool.js'

function responseHeaders(res) {
  const out = {}
  const headers = res && res.headers
  if (!headers) return out
  if (typeof headers.forEach === 'function') {
    headers.forEach((value, key) => { out[String(key).toLowerCase()] = String(value) })
  } else if (typeof headers === 'object') {
    for (const [key, value] of Object.entries(headers)) out[String(key).toLowerCase()] = String(value)
  }
  return out
}

async function inspectProxyResponse(res) {
  if (!res || (res.status !== 403 && res.status !== 407)) return { proxyBlocked: false }
  const headers = responseHeaders(res)
  const first = classifyProxyBlock({ status: res.status, headers, body: '' })
  if (first.proxyBlocked) return first
  if (res.status === 403 && typeof res.clone === 'function') {
    try {
      const body = await readTextLimited(res.clone(), 64 * 1024)
      return classifyProxyBlock({ status: res.status, headers, body })
    } catch (err) { ignoreError('fetch-for-ref.js: unreadable proxy block body', err) }
  }
  return { proxyBlocked: false }
}

export function createFetchForRef({
  live, normalizeSlots, parseOauthRef, resolveEffectiveProxy, proxyFetch,
  shouldBypassProxy, pickPoolProxy: injectedPick, recordPoolResult: injectedRecord, sharedPoolState,
}) {
  const fetchForRef = (ref) => {
    const parsed = parseOauthRef(ref)
    if (!parsed) return null
    const cfg = live()
    const slot = normalizeSlots(cfg.slots).find((s) => s.provider === parsed.provider && s.index === parsed.index)
    if (!slot) return null
    const effective = resolveEffectiveProxy({ pluginProxy: slot.proxyUrl })
    const bypass = Array.isArray(slot.proxyBypass) ? slot.proxyBypass : []
    const withBypass = (proxied) => {
      if (!bypass.length) return proxied
      return (url, init) => shouldBypassProxy(bypass, String(url)) ? fetch(url, init) : proxied(url, init)
    }
    if (effective) {
      const proxied = proxyFetch(effective)
      return proxied ? withBypass(proxied) : null
    }
    // #1050/#1272: no per-slot proxy - pick a sticky fallback pool proxy and
    // fail over inside the same country/region when its exit IP is blocked.
    const pickFn = injectedPick || pickPoolProxy
    const recordFn = injectedRecord || recordPoolResult
    const state = sharedPoolState
    const vendor = parsed.provider
    const geo = normalizeGeoSafeConfig(cfg.proxyGeoSafeFailover)
    const entries = normalizePoolEntries(cfg.proxyPool)
    if (!entries.length) return null
    const cooldownMs = Number(cfg.proxyPoolCooldownMs) || undefined
    const chooseProxy = (attempted) => {
      const now = Date.now()
      const sticky = getStickyProxy(state, ref, now, vendor)
      if (sticky && !attempted.has(sticky) && entries.some((entry) => entry.url === sticky)) return sticky
      const candidate = pickPoolProxyForVendor(entries, state, vendor, now)
      if (candidate && !attempted.has(candidate)) {
        setStickyProxy(state, ref, candidate)
        return candidate
      }
      const legacy = pickFn(cfg.proxyPool, state, now)
      return legacy && !attempted.has(legacy) ? legacy : null
    }
    const escalate = (attempted, reason) => {
      const err = new Error('vendor http 403: proxy exit blocked on ' + attempted.size + ' proxies (' + reason + ')')
      err.status = 403
      err.code = 'VENDOR'
      err.proxyBlockedEscalated = true
      return err
    }
    const blockedFailure = (proxyUrl, cause, verdict, attempted) => {
      const follow = failoverProxyForAccount({
        entries, state, accountId: ref, vendor, failedProxyId: proxyUrl, now: Date.now(), config: geo,
      })
      const lastReason = verdict && verdict.reason ? verdict.reason : 'proxy_blocked'
      if (attempted.size >= Math.max(1, geo.maxProxyRetriesPerRequest)) {
        throw escalate(attempted, lastReason)
      }
      if (!follow.ok) {
        throw proxyBlockedError(cause, { reason: follow.reason || lastReason, status: 403 })
      }
      return true
    }
    return async (url, init) => {
      const attempted = new Set()
      while (true) {
        const proxyUrl = chooseProxy(attempted)
        if (!proxyUrl) {
          if (attempted.size === 0) return null
          throw proxyBlockedError(null, { reason: 'no_same_region_proxy', status: 403 })
        }
        attempted.add(proxyUrl)
        const pooled = proxyFetch(proxyUrl)
        if (!pooled) {
          recordFn(state, proxyUrl, false, Date.now(), cooldownMs)
          if (attempted.size >= Math.max(1, geo.maxProxyRetriesPerRequest)) throw new Error('no usable proxy in pool')
          continue
        }
        let res
        try {
          res = await pooled(url, init)
        } catch (err) {
          const verdict = classifyProxyBlock({ ...(err || {}), viaProxy: true })
          if (geo.enabled && verdict.proxyBlocked) {
            blockedFailure(proxyUrl, err, verdict, attempted)
            continue
          }
          recordFn(state, proxyUrl, false, Date.now(), cooldownMs)
          throw err
        }
        if (geo.enabled) {
          const verdict = await inspectProxyResponse(res)
          if (verdict.proxyBlocked) {
            blockedFailure(proxyUrl, null, verdict, attempted)
            continue
          }
        }
        recordFn(state, proxyUrl, true, Date.now(), cooldownMs)
        return res
      }
    }
  }

  return fetchForRef
}
