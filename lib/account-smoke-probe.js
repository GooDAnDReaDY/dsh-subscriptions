import { ignoreError, ignoreErr } from './catch-log.js'
import { sanitizeSecrets } from './secret-scan.js'
import { normalizeSlots, vendorConfig } from './accounts.js'
import { getVendor } from './vendors/index.js'
import { normalizePoolEntries, maskProxyUrl } from './proxy-pool.js'
import { parseProxyUrl, proxyFetch } from './proxy.js'
import { classifyProxyBlock } from './transport-errors.js'
import { parseOauthRef, oauthRef, isProvider } from './refs.js'

export const SMOKE_PROBE_COOLDOWN_MS = 15_000
export const SMOKE_STEP_TIMEOUT_MS = 15_000
const PROXY_PROBE_URL = 'https://api.openai.com/v1/models'
const REF_LIKE = /^[A-Za-z0-9:_-]{1,80}$/
const PROVIDER_LIKE = /^[a-z0-9_-]+$/i
const DIGITS_ONLY = /^[1-9][0-9]*$/

const lastAttemptByRef = new Map()
const inFlightByRef = new Map()
const lastProbeByRef = new Map()

export function sanitizeProbeText(value, max = 240) {
  let text = sanitizeSecrets(String(value == null ? '' : value))
  text = text.replace(/(\/\/)[^/\s@]+@/g, '$1***:***@')
  return max > 0 ? text.slice(0, max) : text
}

function sanitizeError(err, max = 240) {
  if (!err) return { code: 'ERROR', message: 'unknown error' }
  const code = String((err && err.code) || (err && err.name === 'TimeoutError' ? 'TIMEOUT' : 'ERROR')).slice(0, 64)
  return { code, message: sanitizeProbeText((err && err.message) || err, max) }
}

export function isSmokeProbeInFlight(ref) {
  return inFlightByRef.has(String(ref || ''))
}

export function getLastSmokeProbe(ref) {
  return lastProbeByRef.get(String(ref || '')) || null
}

export function resetSmokeProbeStateForTests() {
  lastAttemptByRef.clear()
  inFlightByRef.clear()
  lastProbeByRef.clear()
}

async function runStep(name, fn, { timeoutMs, now }) {
  const started = now()
  const controller = new AbortController()
  let timer = null
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = /** @type {Error & { code?: string }} */ (new Error('probe step timeout'))
      err.code = 'TIMEOUT'
      try { controller.abort() } catch (errAbort) { ignoreError('account-smoke-probe.js: abort after timeout', errAbort) }
      reject(err)
    }, Math.max(1, timeoutMs))
  })
  const work = Promise.resolve().then(() => fn(controller.signal))
  work.catch(ignoreErr('account-smoke-probe.js: step completed after timeout'))
  try {
    const detail = await Promise.race([work, timeoutPromise])
    const out = { name, ok: true, ms: Math.max(0, now() - started) }
    if (detail && typeof detail === 'object') Object.assign(out, detail)
    return out
  } catch (err) {
    return { name, ok: false, ms: Math.max(0, now() - started), error: sanitizeError(err) }
  } finally {
    if (timer) clearTimeout(timer)
    try { controller.abort() } catch (errAbort) { ignoreError('account-smoke-probe.js: final abort', errAbort) }
  }
}

function resolveTarget(input) {
  const rawRef = String(input.ref || '').trim()
  if (rawRef && !REF_LIKE.test(rawRef)) {
    const bad = /** @type {Error & { code?: string }} */ (new Error('invalid account reference'))
    bad.code = 'INVALID_REF'
    throw bad
  }
  let parsed = parseOauthRef(rawRef)
  let provider = String(input.provider || (parsed && parsed.provider) || '').toLowerCase()
  let index = Number(input.index || (parsed && parsed.index) || 0)
  const pieces = rawRef.split(':')
  if (!parsed && pieces.length === 2 && PROVIDER_LIKE.test(pieces[0]) && DIGITS_ONLY.test(pieces[1])) {
    provider = pieces[0].toLowerCase()
    index = Number(pieces[1])
  }
  if (!isProvider(provider) || !Number.isInteger(index) || index < 1) {
    const err = /** @type {Error & { code?: string }} */ (new Error('invalid account reference'))
    err.code = 'INVALID_REF'
    throw err
  }
  return { ref: rawRef || oauthRef(provider, index), provider, index }
}

function firstModel(vendor, cfg, blob, input) {
  if (input.model) return String(input.model)
  const candidates = [
    cfg && Array.isArray(cfg.models) ? cfg.models : null,
    typeof vendor.defaults === 'function' ? (vendor.defaults() || {}).models : null,
    Array.isArray(blob && blob.models) ? blob.models : null,
  ]
  for (const list of candidates) {
    if (!Array.isArray(list)) continue
    for (const row of list) {
      const id = typeof row === 'string' ? row : (row && (row.id || row.slug || row.name))
      if (id) return String(id)
    }
  }
  return 'default'
}

function assignedProxy(liveConfig, provider, index) {
  const slot = normalizeSlots(liveConfig && liveConfig.slots).find((s) => s.provider === provider && s.index === index)
  if (slot && slot.proxyUrl) return { url: slot.proxyUrl, source: 'slot' }
  const entries = normalizePoolEntries(liveConfig && liveConfig.proxyPool)
  if (entries.length) return { url: entries[0].url, source: 'pool' }
  return null
}

function proxyProbeTarget(input, vendor, cfg) {
  if (input.proxyProbeUrl) return String(input.proxyProbeUrl)
  const defaults = vendor && typeof vendor.defaults === 'function' ? (vendor.defaults() || {}) : {}
  const base = String((cfg && (cfg.baseUrl || cfg.apiBase)) || defaults.baseUrl || defaults.apiBase || '').replace(/\/+$/, '')
  return base ? base + '/models' : PROXY_PROBE_URL
}

function streamErrorFromFinish(reason) {
  const failure = (reason && reason.failure) || {}
  const err = /** @type {Error & { code?: string, status?: number }} */ (new Error(String(failure.message || 'upstream stream failed')))
  err.code = failure.code || 'STREAM_ERROR'
  if (failure.status) err.status = failure.status
  return err
}

function inspectChunk(chunk) {
  if (!chunk || typeof chunk !== 'object') return { meaningful: false, kind: null }
  const type = String(chunk.type || '')
  if (type === 'finish') return { meaningful: false, kind: 'finish', reason: chunk.reason || null }
  const meaningful = /^(text|text-delta|reasoning|reasoning-delta|tool-call|tool-call-delta|content|content-block|block-start)$/.test(type)
    || typeof chunk.text === 'string' || typeof chunk.delta === 'string'
  return { meaningful, kind: type || null }
}

async function consumeProbeStream({ vendor, blob, cfg, doFetch, ref, signal, model, tools, now, timeoutMs }) {
  const started = now()
  let ttftMs = null
  let chunks = 0
  let finishKind = null
  let sawToolCall = false
  const options = {
    model,
    messages: [{ role: 'user', content: tools ? 'Call smoke_tool with empty arguments.' : 'Reply OK' }],
    maxTokens: 4,
    max_tokens: 4,
    ...(tools ? { tools } : {}),
  }
  const iterator = vendor.streamOnce({
    blob,
    options,
    fetchImpl: doFetch,
    headers: {},
    config: cfg,
    signal,
    accountId: ref,
    saveBlob: async () => {},
  })[Symbol.asyncIterator]()
  let streamTimer = null
  try {
    while (true) {
      const timeoutPromise = new Promise((_, reject) => {
        streamTimer = setTimeout(() => {
          const err = /** @type {Error & { code?: string }} */ (new Error('stream step timeout'))
          err.code = 'TIMEOUT'
          reject(err)
        }, Math.max(1, timeoutMs))
      })
      const next = await Promise.race([iterator.next(), timeoutPromise])
      if (streamTimer) { clearTimeout(streamTimer); streamTimer = null }
      if (next.done) break
      chunks += 1
      const info = inspectChunk(next.value)
      if (info.meaningful) {
        if (ttftMs == null) ttftMs = Math.max(0, now() - started)
        if (/tool-call/.test(String(info.kind || ''))) sawToolCall = true
      }
      if (next.value && next.value.type === 'tool-call-delta') sawToolCall = true
      if (info.kind === 'finish') {
        finishKind = info.reason && info.reason.kind ? String(info.reason.kind) : 'stop'
        if (finishKind === 'error') throw streamErrorFromFinish(info.reason)
        break
      }
    }
  } finally {
    if (streamTimer) clearTimeout(streamTimer)
    try { await iterator.return?.() } catch (closeErr) { ignoreError('account-smoke-probe.js: close probe stream', closeErr) }
  }
  if (!chunks) throw new Error('stream returned no chunks')
  return { ttftMs, chunks, finishKind, sawToolCall }
}

export function runAccountSmokeProbe(input = {}) {
  const now = typeof input.now === 'function' ? input.now : () => Date.now()
  const timeoutMs = Math.max(1, Number(input.stepTimeoutMs) || SMOKE_STEP_TIMEOUT_MS)
  const target = resolveTarget(input)
  const { ref, provider, index } = target
  if (inFlightByRef.has(ref)) return inFlightByRef.get(ref)
  const previous = lastAttemptByRef.get(ref)
  if (previous != null && now() - previous < SMOKE_PROBE_COOLDOWN_MS && !input.ignoreCooldown) {
    return Promise.resolve({
      ok: false, ref, provider, index, rateLimited: true, failedStep: null, steps: [],
      retryAfterMs: Math.max(0, SMOKE_PROBE_COOLDOWN_MS - (now() - previous)),
      at: now(),
      error: { code: 'RATE_LIMITED', message: 'smoke probe rate limited (1 per 15s per account)' },
    })
  }
  lastAttemptByRef.set(ref, now())

  const run = (async () => {
    const liveConfig = typeof input.live === 'function' ? (input.live() || {}) : (input.live || {})
    let vendor = input.vendor
    if (!vendor) {
      try { vendor = getVendor(provider) } catch { vendor = null }
    }
    const cfg = input.config || (vendor && typeof vendor.defaults === 'function' ? { ...(vendor.defaults() || {}), ...vendorConfig(provider, liveConfig) } : vendorConfig(provider, liveConfig))
    const store = input.store || {}
    const refFetch = typeof input.fetchForRef === 'function' ? input.fetchForRef(ref) : null
    const baseFetch = input.fetchImpl || refFetch || fetch
    const includeToolCheck = input.includeToolCheck === true
    const steps = []
    let blob = null
    let doFetch = baseFetch

    const authStep = await runStep('auth', async (signal) => {
      if (!store || typeof store.loadBlob !== 'function') throw new Error('credential store unavailable')
      const loaded = await store.loadBlob(ref)
      if (!loaded) {
        const err = /** @type {Error & { code?: string }} */ (new Error('no credentials for account'))
        err.code = 'AUTH'
        throw err
      }
      let fresh = loaded
      if (typeof store.ensureFresh === 'function') fresh = await store.ensureFresh(provider, loaded, ref)
      blob = fresh || loaded
      if (signal.aborted) {
        const err = /** @type {Error & { code?: string }} */ (new Error('auth aborted'))
        err.code = 'ABORTED'
        throw err
      }
      return { hasCredential: true, refreshed: fresh !== loaded }
    }, { timeoutMs, now })
    steps.push(authStep)

    const proxy = assignedProxy(liveConfig, provider, index)
    const proxyStep = await runStep('proxy', async (signal) => {
      if (!proxy) return { skipped: true, reason: 'no_proxy_assigned' }
      const parsed = parseProxyUrl(proxy.url)
      if (!parsed) {
        const err = /** @type {Error & { code?: string }} */ (new Error('invalid proxy URL'))
        err.code = 'INVALID_PROXY'
        throw err
      }
      const proxied = typeof input.proxyFetchImpl === 'function'
        ? input.proxyFetchImpl(proxy.url)
        : ((refFetch && !input.fetchImpl ? refFetch : null) || proxyFetch(proxy.url) || baseFetch)
      const fetched = await proxied(proxyProbeTarget(input, vendor, cfg), { method: 'GET', signal })
      if (fetched && fetched.body && typeof fetched.body.cancel === 'function') {
        fetched.body.cancel().catch(ignoreErr('account-smoke-probe.js: cancel proxy probe body'))
      }
      if (fetched && fetched.status === 407) {
        const err = /** @type {Error & { code?: string }} */ (new Error('proxy authentication required'))
        err.code = 'proxy_ip_blocked'
        throw err
      }
      const verdict = fetched ? classifyProxyBlock({ status: fetched.status, headers: fetched.headers }) : { proxyBlocked: false }
      if (verdict && verdict.proxyBlocked) {
        const err = /** @type {Error & { code?: string }} */ (new Error('proxy exit blocked: ' + String(verdict.reason || 'blocked')))
        err.code = 'proxy_ip_blocked'
        throw err
      }
      return { skipped: false, proxy: maskProxyUrl(proxy.url), source: proxy.source, status: fetched ? fetched.status : 0 }
    }, { timeoutMs, now })
    steps.push(proxyStep)

    const catalogStep = await runStep('catalog', async (signal) => {
      if (!blob) {
        const err = /** @type {Error & { code?: string }} */ (new Error('no credentials after auth step'))
        err.code = 'AUTH'
        throw err
      }
      if (!vendor) {
        const err = /** @type {Error & { code?: string }} */ (new Error('vendor unavailable'))
        err.code = 'VENDOR'
        throw err
      }
      doFetch = (url, init = {}) => baseFetch(url, { ...init, signal: init.signal || signal })
      if (typeof vendor.check === 'function') {
        await vendor.check(blob, cfg, doFetch)
        return { method: 'check' }
      }
      if (typeof vendor.listModels === 'function') {
        const models = await vendor.listModels(blob, cfg, doFetch)
        return { method: 'listModels', models: Array.isArray(models) ? models.length : 0 }
      }
      if (typeof vendor.usage === 'function') {
        await vendor.usage(blob, cfg, doFetch)
        return { method: 'usage' }
      }
      return { skipped: true, reason: 'no_catalog_method' }
    }, { timeoutMs, now })
    steps.push(catalogStep)

    const model = firstModel(vendor || {}, cfg, blob, input)
    let streamResult = null
    const streamStep = await runStep('stream', async (signal) => {
      if (!blob || !vendor) {
        const err = /** @type {Error & { code?: string }} */ (new Error('stream prerequisites missing'))
        err.code = !blob ? 'AUTH' : 'VENDOR'
        throw err
      }
      streamResult = await consumeProbeStream({
        vendor, blob, cfg, doFetch, ref, signal, model, tools: null, now, timeoutMs,
      })
      return { ttftMs: streamResult.ttftMs, chunks: streamResult.chunks, finish: streamResult.finishKind, model }
    }, { timeoutMs, now })
    steps.push(streamStep)

    const toolsStep = await runStep('tools', async (signal) => {
      if (!includeToolCheck) return { skipped: true, reason: 'tool_check_disabled' }
      if (!blob || !vendor) {
        const err = /** @type {Error & { code?: string }} */ (new Error('tools prerequisites missing'))
        err.code = !blob ? 'AUTH' : 'VENDOR'
        throw err
      }
      const tools = [{ name: 'smoke_tool', description: 'Smoke probe tool', parameters: { type: 'object', properties: {}, additionalProperties: false } }]
      const result = await consumeProbeStream({
        vendor, blob, cfg, doFetch, ref, signal, model, tools, now, timeoutMs,
      })
      if (!result.sawToolCall && result.finishKind !== 'tool-calls' && result.finishKind !== 'tool_calls') {
        const err = /** @type {Error & { code?: string }} */ (new Error('model did not emit a tool call'))
        err.code = 'TOOL_CALL_UNSUPPORTED'
        throw err
      }
      return { sawToolCall: result.sawToolCall, finish: result.finishKind, chunks: result.chunks }
    }, { timeoutMs, now })
    steps.push(toolsStep)

    const failedStep = (steps.find((step) => !step.ok) || {}).name || null
    const result = {
      at: now(),
      ref,
      provider,
      index,
      ok: !failedStep,
      failedStep,
      ttftMs: streamStep.ok && streamResult ? streamResult.ttftMs : null,
      steps,
      ...(failedStep ? { error: (steps.find((step) => step.name === failedStep) || {}).error || null } : {}),
    }
    lastProbeByRef.set(ref, result)
    if (typeof store.rememberProbe === 'function') {
      try { store.rememberProbe(ref, result) } catch (err) { ignoreError('account-smoke-probe.js: remember probe', err) }
    }
    return result
  })()

  let tracked = null
  tracked = run.finally(() => {
    if (inFlightByRef.get(ref) === tracked) inFlightByRef.delete(ref)
    lastAttemptByRef.set(ref, now())
  })
  inFlightByRef.set(ref, tracked)
  return tracked
}

export async function runProxySmokeProbe(input = {}) {
  const now = typeof input.now === 'function' ? input.now : () => Date.now()
  const timeoutMs = Math.max(1, Number(input.timeoutMs) || SMOKE_STEP_TIMEOUT_MS)
  const rawProxy = String(input.proxyUrl || '').trim()
  const proxyId = String(input.proxyId || '').slice(0, 80)
  const targetUrl = String(input.targetUrl || PROXY_PROBE_URL)
  const started = now()
  if (!parseProxyUrl(rawProxy)) {
    return {
      ok: false, at: now(), proxyId, proxy: maskProxyUrl(rawProxy), failedStep: 'proxy', ms: 0,
      steps: [{ name: 'proxy', ok: false, ms: 0, error: { code: 'INVALID_PROXY', message: 'invalid proxy URL' } }],
      error: { code: 'INVALID_PROXY', message: 'invalid proxy URL' },
    }
  }
  const proxied = typeof input.proxyFetchImpl === 'function' ? input.proxyFetchImpl(rawProxy) : proxyFetch(rawProxy)
  if (typeof proxied !== 'function') {
    return {
      ok: false, at: now(), proxyId, proxy: maskProxyUrl(rawProxy), failedStep: 'proxy', ms: 0,
      steps: [{ name: 'proxy', ok: false, ms: 0, error: { code: 'INVALID_PROXY', message: 'proxy dispatcher unavailable' } }],
      error: { code: 'INVALID_PROXY', message: 'proxy dispatcher unavailable' },
    }
  }
  const step = await runStep('proxy', async (signal) => {
    const res = await proxied(targetUrl, { method: 'GET', signal })
    const verdict = res ? classifyProxyBlock({ status: res.status, headers: res.headers }) : { proxyBlocked: false }
    if (res && (res.status === 407 || (verdict && verdict.proxyBlocked))) {
      const err = /** @type {Error & { code?: string }} */ (new Error('proxy blocked: ' + String((verdict && verdict.reason) || 'auth_required')))
      err.code = 'proxy_ip_blocked'
      throw err
    }
    return { proxy: maskProxyUrl(rawProxy), status: res ? res.status : 0, reachable: Boolean(res) }
  }, { timeoutMs, now })
  return {
    at: now(),
    proxyId,
    proxy: maskProxyUrl(rawProxy),
    ok: step.ok,
    failedStep: step.ok ? null : 'proxy',
    ms: Math.max(0, now() - started),
    steps: [step],
    ...(step.ok ? {} : { error: step.error }),
  }
}
