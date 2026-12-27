import { parseProxyUrl } from './proxy.js'

// #1050: fallback proxy pool. A slot proxy always wins; when a slot has none,
// the pool supplies the next healthy proxy. Dead entries get a cooldown instead
// of being retried on every request.
// #1272: entries may carry { url, country, region, stickyGroup } metadata for
// geo-safe per-vendor failover when an exit IP is blocked.
export const DEFAULT_POOL_COOLDOWN_MS = 60_000
export const DEFAULT_GEO_FAILOVER = Object.freeze({
  enabled: false,
  strictGeoMatch: true,
  proxyQuarantineMs: 1_800_000,
  maxProxyRetriesPerRequest: 2,
})

/** @returns {Map<string, { failures: number, blockedUntil: number, blockedVendors?: Record<string, number> }>} */
export function createPoolState() {
  return new Map()
}

function numberOr(value, fallback, min = 0) {
  const n = Number(value)
  return Number.isFinite(n) && n >= min ? n : fallback
}

export function normalizeGeoSafeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  return {
    enabled: src.enabled === true,
    strictGeoMatch: src.strictGeoMatch !== false,
    proxyQuarantineMs: Math.floor(numberOr(src.proxyQuarantineMs, DEFAULT_GEO_FAILOVER.proxyQuarantineMs, 1000)),
    maxProxyRetriesPerRequest: Math.floor(numberOr(src.maxProxyRetriesPerRequest, DEFAULT_GEO_FAILOVER.maxProxyRetriesPerRequest, 0)),
  }
}

/** @param {any[]} entries */
export function normalizePoolEntries(entries) {
  const list = Array.isArray(entries) ? entries : []
  const out = []
  const seen = new Set()
  for (const entry of list) {
    const raw = entry && typeof entry === 'object' ? entry : { url: entry }
    const url = String(raw.url || raw.proxyUrl || '').trim()
    if (!url || seen.has(url)) continue
    if (!parseProxyUrl(url)) continue
    seen.add(url)
    const country = String(raw.country || '').trim().toUpperCase().slice(0, 8)
    const region = String(raw.region || raw.country || '').trim().toUpperCase().slice(0, 16)
    out.push({
      url,
      id: String(raw.id || '').trim() || url,
      country: country || region,
      region,
      stickyGroup: String(raw.stickyGroup || '').trim(),
    })
  }
  return out
}

/** @param {any[]} entries */
export function normalizePool(entries) {
  return normalizePoolEntries(entries).map((entry) => entry.url)
}

/** Mask proxy credentials before exposing a URL in logs, diagnostics or API. */
export function maskProxyUrl(raw) {
  const text = String(raw || '')
  const parsed = parseProxyUrl(text)
  if (!parsed || !parsed.auth) return text
  try {
    const url = new URL(text)
    url.username = '***'
    url.password = ''
    return url.toString().replace('***@', '***:***@')
  } catch {
    return text.replace(/(\/\/)[^/@]+@/, '$1***:***@')
  }
}

function vendorUntil(row, vendor) {
  const value = row && row.blockedVendors && vendor ? row.blockedVendors[String(vendor).toLowerCase()] : 0
  return Number(value) || 0
}

function blockedForVendor(row, vendor, now) {
  if (!row) return false
  if (Number(row.blockedUntil) > now) return true
  if (!vendor) return false
  return vendorUntil(row, vendor) > now
}

/**
 * Next proxy to use, skipping entries in cooldown. Returns null for an empty
 * (or fully blocked) pool so the caller can fall back to a direct connection.
 * @param {any[]} entries
 * @param {Map<string, any>} state
 * @param {number} now
 */
export function pickPoolProxy(entries, state = createPoolState(), now = Date.now()) {
  const pool = normalizePool(entries)
  if (!pool.length) return null
  for (const entry of pool) {
    const row = state.get(entry)
    if (row && Number(row.blockedUntil) > now) continue
    return entry
  }
  return null
}

/** Pick the first proxy healthy for a specific vendor. */
export function pickPoolProxyForVendor(entries, state = createPoolState(), vendor = '', now = Date.now()) {
  for (const item of normalizePoolEntries(entries)) {
    if (blockedForVendor(state.get(item.url), vendor, now)) continue
    return item.url
  }
  return null
}

/**
 * @param {Map<string, any>} state
 * @param {string} entry
 * @param {boolean} ok
 * @param {number} now
 * @param {number} cooldownMs
 */
export function recordPoolResult(state, entry, ok, now = Date.now(), cooldownMs = DEFAULT_POOL_COOLDOWN_MS) {
  const key = String(entry || '').trim()
  if (!state || !key) return null
  const prev = state.get(key) || { failures: 0, blockedUntil: 0 }
  if (ok) {
    const row = { ...prev, failures: 0, blockedUntil: 0 }
    state.set(key, row)
    return row
  }
  const failures = Number(prev.failures || 0) + 1
  const backoff = Math.min(cooldownMs * failures, cooldownMs * 8)
  const row = { ...prev, failures, blockedUntil: Number(now) + backoff }
  state.set(key, row)
  return row
}

/** Mark one proxy exit blocked for one vendor with exponential backoff. */
export function markProxyVendorBlocked(state, url, vendor, now = Date.now(), quarantineMs = DEFAULT_GEO_FAILOVER.proxyQuarantineMs) {
  const key = String(url || '').trim()
  const name = String(vendor || '').trim().toLowerCase()
  if (!state || !key || !name) return null
  const prev = state.get(key) || { failures: 0, blockedUntil: 0 }
  const failuresByVendor = { ...(prev.blockedVendorFailures || {}) }
  const count = Math.min((Number(failuresByVendor[name]) || 0) + 1, 4)
  failuresByVendor[name] = count
  const base = Math.max(1000, Number(quarantineMs) || DEFAULT_GEO_FAILOVER.proxyQuarantineMs)
  const until = Number(now) + Math.min(base * (2 ** (count - 1)), base * 8)
  const row = {
    ...prev,
    blockedVendors: { ...(prev.blockedVendors || {}), [name]: until },
    blockedVendorFailures: failuresByVendor,
  }
  state.set(key, row)
  return row
}

export function getStickyProxy(state, accountId, now = Date.now(), vendor = '') {
  if (!state || !accountId) return null
  const sticky = state._sticky instanceof Map ? state._sticky.get(String(accountId)) : null
  if (!sticky || !sticky.url) return null
  if (blockedForVendor(state.get(sticky.url), vendor, now)) return null
  return sticky.url
}

export function setStickyProxy(state, accountId, url) {
  if (!state || !accountId || !url) return false
  if (!(state._sticky instanceof Map)) {
    Object.defineProperty(state, '_sticky', { value: new Map(), enumerable: false, configurable: true })
  }
  state._sticky.set(String(accountId), { url: String(url), at: Date.now() })
  while (state._sticky.size > 500) state._sticky.delete(state._sticky.keys().next().value)
  return true
}

/**
 * #1272: quarantine the failed proxy for one vendor and pick another healthy
 * proxy in the same country/region when strictGeoMatch is enabled.
 */
export function failoverProxyForAccount({ entries = [], state = createPoolState(), accountId = '', vendor = '', failedProxyId = '', now = Date.now(), config = {} } = {}) {
  const cfg = normalizeGeoSafeConfig(config)
  const items = normalizePoolEntries(entries)
  const failedUrl = String(failedProxyId || '')
  const failedMeta = items.find((item) => item.url === failedUrl) || (failedUrl ? { url: failedUrl, country: '', region: '' } : null)
  if (failedUrl) markProxyVendorBlocked(state, failedUrl, vendor, now, cfg.proxyQuarantineMs)
  const candidates = items.filter((item) => {
    if (item.url === failedUrl) return false
    if (blockedForVendor(state.get(item.url), vendor, now)) return false
    if (!cfg.strictGeoMatch || !failedMeta) return true
    if (failedMeta.country && item.country !== failedMeta.country) return false
    if (!failedMeta.country && item.country) return false
    if (failedMeta.region && item.region !== failedMeta.region) return false
    return true
  })
  if (!candidates.length) {
    return {
      ok: false,
      reason: cfg.strictGeoMatch && failedMeta && (failedMeta.country || failedMeta.region)
        ? 'no_same_region_proxy'
        : 'no_proxy_available',
      failedProxyId: failedUrl || null,
    }
  }
  const chosen = candidates[0]
  if (accountId) setStickyProxy(state, accountId, chosen.url)
  return {
    ok: true,
    proxy: chosen.url,
    proxyId: chosen.id,
    country: chosen.country,
    region: chosen.region,
    stickyGroup: chosen.stickyGroup,
    reason: 'same_region_failover',
  }
}

/** @param {any[]} entries @param {Map<string, any>} state @param {number} now */
export function snapshotPool(entries, state = createPoolState(), now = Date.now()) {
  return normalizePoolEntries(entries).map((item) => {
    const row = state.get(item.url) || { failures: 0, blockedUntil: 0 }
    const blockedVendors = {}
    for (const [vendor, until] of Object.entries(row.blockedVendors || {})) {
      if (Number(until) > now) blockedVendors[vendor] = Number(until)
    }
    const vendorQuarantined = Object.keys(blockedVendors)
    return {
      entry: maskProxyUrl(item.url),
      id: maskProxyUrl(item.id),
      country: item.country || '',
      region: item.region || '',
      stickyGroup: item.stickyGroup || '',
      failures: Number(row.failures) || 0,
      blockedUntil: Number(row.blockedUntil) || 0,
      blockedVendors,
      vendorQuarantined,
      healthy: !(Number(row.blockedUntil) > now) && vendorQuarantined.length === 0,
    }
  })
}

const sharedState = createPoolState()

/** Shared state used by the host wiring. */
export function sharedPoolState() {
  return sharedState
}
