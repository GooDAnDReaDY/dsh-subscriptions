import { ignoreError } from './catch-log.js'
import { timingSafeEqual } from 'node:crypto'
import { Agent, EnvHttpProxyAgent, fetch as undiciFetch } from 'undici'
import { effectiveConnectAttemptTimeout } from './routing-reliability.js'
import { sanitizeSecrets } from './secret-scan.js'

// Captured once so a fetch patched later (tests, the opencode session-header
// plugin) is still honoured instead of being bypassed.
const nativeFetch = globalThis.fetch

/**
 * #1126: an upstream error body is a place where credentials turn up — providers
 * echo the failing request, and the failing request carries a token. It was
 * being copied into response payloads verbatim at 26 call sites.
 *
 * Applied here rather than inside writeJson: that would also rewrite every
 * successful payload, and sanitizeSecrets redacts e-mail addresses, which the
 * account rows legitimately contain.
 */
export function errorMessage(err, max = 0) {
  // A thrown object without `message` used to stringify as "[object Object]",
  // which hides the one fact the operator needs. Fall back to its code.
  let raw
  if (err instanceof Error) raw = err.message
  else if (err && typeof err === 'object') raw = err.message || err.code || err.error || ''
  else raw = err
  const text = sanitizeSecrets(String(raw == null || raw === '' ? 'error' : raw))
  return max > 0 ? text.slice(0, max) : text
}

export function writeJson(res, code, body) {
  try {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(body))
  } catch (err) { ignoreError("http.js: socket closed", err) }
}

export function writeHtml(res, code, html) {
  try {
    res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(html)
  } catch (err) { ignoreError("http.js: socket closed", err) }
}

export function timingSafeCompare(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export function readBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > maxBytes) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function isLoopbackIPv4(address) {
  if (!address.startsWith('127.')) return false
  const parts = address.split('.')
  if (parts.length !== 4) return false
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

function peerAddress(req) {
  try {
    const socket = req && req.socket
    const address = socket && (socket.remoteAddress || (socket._peername && socket._peername.address))
    return typeof address === 'string' ? address.toLowerCase() : ''
  } catch {
    return ''
  }
}

export function isLoopback(value) {
  if (value && typeof value === 'object' && (value.socket || value.headers)) {
    const address = peerAddress(value)
    if (address) {
      if (address === '::1' || address === 'localhost') return true
      if (address.startsWith('::ffff:')) return isLoopbackIPv4(address.slice('::ffff:'.length))
      return isLoopbackIPv4(address)
    }
    if (!value.socket) {
      const host = (value.headers?.host || '').split(':')[0].toLowerCase()
      if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local')) return true
    }
    return false
  }
  const address = String(value || '').toLowerCase().replace(/^\[|\]$/g, '')
  if (address === 'localhost' || address === 'localhost.' || address === '::1') return true
  if (address.startsWith('::ffff:')) return isLoopbackIPv4(address.slice('::ffff:'.length))
  return isLoopbackIPv4(address)
}



function hostNameOf(hostHeader) {
  const raw = String(Array.isArray(hostHeader) ? (hostHeader[0] || '') : (hostHeader || '')).trim().toLowerCase()
  if (!raw) return ''
  if (raw === '::1') return '::1'
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']')
    return end > 0 ? raw.slice(0, end + 1) : raw
  }
  return raw.split(':')[0]
}

function configuredTrustedHosts(targetCtx) {
  const out = new Set()
  for (const part of String(process.env.DSH_TRUSTED_HOSTS || '').split(',')) {
    const host = hostNameOf(part)
    if (host) out.add(host)
  }
  try {
    const url = targetCtx && targetCtx.webServer && targetCtx.webServer.url
    if (url) out.add(hostNameOf(new URL(url).host))
  } catch (err) { ignoreError("http.js: ignore malformed web server url", err) }
  return out
}

const SHELL_SESSION_COOKIE = /(?:^|;\s*)dsh-auth-[^=;\s]*=/
const DESKTOP_SESSION_COOKIE = /(?:^|;\s*)dsh-desktop-session=[^;\s]+/

/**
 * Reject cross-site and untrusted writes and sensitive reads.
 * Fail-closed: must be loopback, same-origin/same-site, or authentic host credentials (#374).
 * @param {import('node:http').IncomingMessage} request
 * @param {any} [targetCtx]
 * @returns {boolean}
 */
export function isTrustedSettingsRequest(request, targetCtx) {
  const headers = request?.headers || {}

  // 1. Explicit cross-site fetch is always rejected
  const secFetchSite = String(headers['sec-fetch-site'] || '').toLowerCase()
  if (secFetchSite === 'cross-site') return false

  // 2. A valid server bearer token proves the caller knows the secret. Browsers
  // never attach it automatically, so a cross-site page cannot forge it. This
  // must pass before the mutation gate so the CLI and remote helpers
  // (docs/headless-and-remote.md) can write without Origin/Referer (audit 2026-11-29).
  const expectedToken = process.env.DSH_AUTH_TOKEN
  if (expectedToken && typeof headers.authorization === 'string' && headers.authorization.startsWith('Bearer ')
      && timingSafeCompare(headers.authorization.slice(7).trim(), expectedToken)) {
    return true
  }

  // 3. Every mutation must prove its browser origin (#782). A loopback socket is
  // not enough because the LAN bridge rewrites Host and connects over loopback.
  const method = String(request?.method || '').toUpperCase()
  const mutating = method !== '' && method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS'
  if (mutating && !headers.origin && !headers.referer) {
    // #26: DSH Desktop validates dsh-app://app, then strips Origin/Referer
    // before forwarding. The shell's session cookie is the only positive
    // signal left. Presence is not a signature check: DSH still owns cookie
    // validation, and this only relaxes the mutation gate for loopback.
    const cookie = String(headers.cookie || '')
    const shellForwarded = (SHELL_SESSION_COOKIE.test(cookie) || DESKTOP_SESSION_COOKIE.test(cookie)) && isLoopback(request)
    if (!shellForwarded) return false
  }

  // 4. If origin header is present, verify origin matches host (#524)
  const host = String(Array.isArray(headers.host) ? headers.host[0] : (headers.host || headers['x-forwarded-host'] || ''))
  const origin = headers.origin
  if (origin) {
    try {
      const u = new URL(origin)
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        if (!host || u.host.toLowerCase() !== host.toLowerCase()) {
          return false
        }
      } else if (u.protocol === 'dsh-app:') {
        const appHost = u.host.toLowerCase()
        if (appHost && appHost !== 'app' && appHost !== 'localhost') {
          return false
        }
        const remoteAddr = request?.socket?.remoteAddress || request?.connection?.remoteAddress
        const hasRemote = Boolean(remoteAddr || request?.socket || request?.connection)
        if (hasRemote && !isLoopback(request)) {
          return false
        }
      } else {
        return false
      }
    } catch {
      return false
    }
  }

  // 5. If referer header is present and no origin, verify http/https referer matches host (#524)
  const referer = headers.referer
  if (!origin && referer) {
    try {
      const u = new URL(referer)
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        if (!host || u.host.toLowerCase() !== host.toLowerCase()) {
          return false
        }
      } else if (u.protocol === 'dsh-app:') {
        const appHost = u.host.toLowerCase()
        if (appHost && appHost !== 'app' && appHost !== 'localhost') {
          return false
        }
        const remoteAddr = request?.socket?.remoteAddress || request?.connection?.remoteAddress
        const hasRemote = Boolean(remoteAddr || request?.socket || request?.connection)
        if (hasRemote && !isLoopback(request)) {
          return false
        }
      } else {
        return false
      }
    } catch {
      return false
    }
  }

  // 6. Loopback peers must present a loopback or configured Host.
  // A loopback socket with a foreign Host is a DNS-rebinding attempt.
  const peerAddress = request?.socket?.remoteAddress || request?.connection?.remoteAddress
  if (peerAddress && isLoopback(peerAddress)) {
    const host = hostNameOf(headers.host)
    const loopbackHost = host === ''
      || host === 'localhost'
      || host === 'localhost.'
      || host === '127.0.0.1'
      || host === '::1'
      || host === '[::1]'
    if (!loopbackHost && !configuredTrustedHosts(targetCtx).has(host)) return false
  }

  // 7. Delegate to DSH connection service if available (#374)
  let conn = null
  try {
    conn = targetCtx?.connection || request?.connection || (request && Reflect.get(request, 'connectionService'))
  } catch {
    conn = null
  }
  if (conn && typeof conn.requestRejection === 'function') {
    const rejection = conn.requestRejection(request)
    if (rejection === undefined) return true
    return false
  }

  // 8. Loopback request (CLI, local daemon, localhost test)
  if (isLoopback(request)) return true

  // 9. Verified server secret token with exact cookie matching (#374, #492).
  // The bearer form was accepted in step 2, before the mutation gate.
  if (expectedToken) {
    const cookieHeader = headers.cookie
    if (typeof cookieHeader === 'string') {
      const cookies = {}
      for (const part of cookieHeader.split(';')) {
        const eq = part.indexOf('=')
        if (eq !== -1) {
          cookies[part.slice(0, eq).trim()] = part.slice(eq + 1).trim()
        }
      }
      if (timingSafeCompare(cookies.token, expectedToken) || timingSafeCompare(cookies.dsh_token, expectedToken)) {
        return true
      }
    }
  }

  // Otherwise fail-closed (#374)
  return false
}

export function queryOf(req) {
  try {
    return new URL(req.url || '/', 'http://localhost').searchParams
  } catch {
    return new URLSearchParams()
  }
}

/**
 * Fetch with connect/overall timeout using AbortSignal.any.
 */

export function headerSafeValue(value) {
  return String(value == null ? '' : value)
    .replace(/[\r\n]+/g, ' ')
    .replace(/[^\t\x20-\x7e\x80-\xff]/g, '')
}

export function sanitizeHeaderValues(headers) {
  const out = {}
  for (const [key, value] of Object.entries(headers || {})) {
    if (value === undefined || value === null) continue
    out[key] = headerSafeValue(value)
  }
  return out
}

export function sanitizeRequestHeaders(url, init = {}, options = {}) {
  const headers = sanitizeHeaderValues(init.headers || {})
  if (!url) return headers
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      delete headers.authorization
      delete headers.Authorization
      delete headers.cookie
      delete headers.Cookie
      return headers
    }
    const allowedOrigins = options.allowedOrigins || []
    if (allowedOrigins.length > 0) {
      const targetOrigin = parsed.origin.toLowerCase()
      const isAllowed = allowedOrigins.some(o => {
        try { return new URL(o).origin.toLowerCase() === targetOrigin } catch { return false }
      })
      if (!isAllowed) {
        delete headers.authorization
        delete headers.Authorization
        delete headers.cookie
        delete headers.Cookie
      }
    }
  } catch (err) {
    ignoreError('http.js: request header sanitize', err)
    return headers
  }
  return headers
}

export function isTimeoutError(err) {
  if (!err) return false
  return err.name === 'TimeoutError'
    || err.code === 'ETIMEDOUT'
    || (err.name === 'AbortError' && String(err.message || '').toLowerCase().includes('timeout'))
    || String(err.message || '').toLowerCase().includes('aborted due to timeout')
    || String(err.message || '').toLowerCase().includes('timed out')
}

// #29: Node's NODE_USE_ENV_PROXY only affects the built-in fetch, and a bare
// Agent ignores http(s)_proxy entirely, so honour the same env contract here.
export function envProxyConfigured(env = process.env) {
  const flag = String(env.NODE_USE_ENV_PROXY || '').toLowerCase()
  if (flag !== '1' && flag !== 'true') return false
  return Boolean(env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy)
}

function stripHostnameBrackets(h) {
  return (h.startsWith('[') && h.endsWith(']')) ? h.slice(1, -1) : h
}

// #1001: determine whether the env proxy applies to targetUrl or is bypassed by NO_PROXY/no_proxy.
// Port-specific entries (e.g. 127.0.0.1:8080) only bypass matching target ports.
export function envProxyForUrl(url, env = process.env) {
  if (!envProxyConfigured(env)) return false
  const noProxy = env.NO_PROXY || env.no_proxy
  if (!noProxy) return true
  const list = String(noProxy).split(',').map((s) => s.trim()).filter(Boolean)
  if (!list.length) return true
  try {
    const parsed = new URL(String(url))
    const host = parsed.hostname.toLowerCase()
    const targetPort = parsed.port || (parsed.protocol === 'https:' ? '443' : parsed.protocol === 'http:' ? '80' : '')
    for (const raw of list) {
      let entry = raw.trim().toLowerCase()
      if (entry === '*') return false
      let entryHost = entry
      let entryPort = ''
      if (entry.startsWith('[')) {
        const closing = entry.indexOf(']')
        if (closing >= 0) {
          entryHost = entry.slice(0, closing + 1)
          const rest = entry.slice(closing + 1)
          if (rest.startsWith(':')) entryPort = rest.slice(1)
        }
      } else {
        entry = entry.replace(/^\*\./, '').replace(/^\./, '')
        const colon = entry.indexOf(':')
        if (colon >= 0) {
          entryHost = entry.slice(0, colon)
          entryPort = entry.slice(colon + 1)
        } else {
          entryHost = entry
        }
      }
      entryHost = entryHost.replace(/^\*\./, '').replace(/^\./, '')
      if (entryPort && entryPort !== targetPort) continue

      const cleanHost = stripHostnameBrackets(host)
      const cleanEntryHost = stripHostnameBrackets(entryHost)
      if (cleanHost === cleanEntryHost || cleanHost.endsWith('.' + cleanEntryHost)) return false
    }
  } catch {
    return true
  }
  return true
}

const connectDispatchers = new Map()
function connectDispatcher() {
  const timeout = effectiveConnectAttemptTimeout(process.env.DSH_CONNECT_ATTEMPT_TIMEOUT_MS)
  const proxied = envProxyConfigured()
  const key = `${proxied ? 'env' : 'direct'}:${timeout}`
  if (!connectDispatchers.has(key)) {
    const options = { connect: { timeout } }
    connectDispatchers.set(key, proxied ? new EnvHttpProxyAgent(options) : new Agent(options))
  }
  return connectDispatchers.get(key)
}

/**
 * @param {any} fetchImpl
 * @param {string} url
 * @param {any} [init]
 * @param {{ timeoutMs?: number, allowedOrigins?: string[], stream?: boolean }} [options]
 */
export async function fetchWithTimeout(fetchImpl, url, init = {}, { timeoutMs = 30000, allowedOrigins, stream = false } = {}) {
  const safeHeaders = sanitizeRequestHeaders(url, init, { allowedOrigins })
  init = { ...init, headers: safeHeaders }
  let impl = fetchImpl || fetch
  if (!init.dispatcher && impl === nativeFetch) {
    // Node's global fetch rejects a dispatcher created by the standalone undici
    // package with UND_ERR_INVALID_ARG, so route that case through undici's own
    // fetch instead of borrowing the global one.
    impl = undiciFetch
    init.dispatcher = connectDispatcher()
  }
  if (!timeoutMs || timeoutMs <= 0) return impl(url, init)
  const controller = new AbortController()
  let timer = setTimeout(() => {
    controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
  }, timeoutMs)

  const signal = init.signal
    ? AbortSignal.any([init.signal, controller.signal])
    : controller.signal

  try {
    const res = await impl(url, { ...init, signal })
    if (stream) {
      clearTimeout(timer)
      return res
    }
    if (typeof timer?.unref === 'function') timer.unref()
    return res
  } catch (err) {
    clearTimeout(timer)
    if (controller.signal.aborted && !isTimeoutError(err)) {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    }
    throw err
  }
}

/**
 * #927: pair a fetch implementation with a dispatcher without breaking Node's
 * global fetch. When the native fetch is in use, route through undici's own
 * fetch (the only one that accepts a standalone-undici dispatcher); a fetch
 * replaced after module load keeps its wrapper and receives the dispatcher.
 * @param {any} fetchImpl
 * @param {any} dispatcher
 * @returns {(url: string, init?: any) => Promise<any>}
 */
export function fetchWithPinnedDispatcher(fetchImpl, dispatcher) {
  const impl = fetchImpl || globalThis.fetch
  if (!dispatcher) {
    // Honour the env proxy explicitly instead of relying on the runtime flag,
    // which Node reads at startup only (#927, #1001).
    if (impl === nativeFetch && envProxyConfigured()) {
      const proxy = connectDispatcher()
      return (url, init = {}) => envProxyForUrl(url) ? undiciFetch(url, { ...init, dispatcher: proxy }) : impl(url, init)
    }
    return (url, init = {}) => impl(url, init)
  }
  if (impl === nativeFetch) return (url, init = {}) => undiciFetch(url, { ...init, dispatcher })
  return (url, init = {}) => impl(url, { ...init, dispatcher })
}

export function safeJsonHandler(fn) {
  return async (req, res) => {
    try {
      await fn(req, res)
    } catch (err) {
      const status = Number(err && (err.status || err.statusCode) || 500)
      const code = (err && err.code) || "INTERNAL_ERROR"
      const message = String((err && err.message) || err || "Internal server error")
      writeJson(res, status >= 400 && status < 600 ? status : 500, {
        ok: false,
        error: { code, message },
      })
    }
  }
}

export function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

export function vendorFetch(fetchImpl, timeoutMs = 15000) {
  return (url, init, options) => fetchWithTimeout(fetchImpl || fetch, url, init, { timeoutMs, ...(options || {}) })
}
