import http from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { ignoreError } from './catch-log.js'
import { isLoopback } from './http.js'
import { isProvider } from './refs.js'
import { findPreset } from './routing-presets.js'
import { normalizeTools } from './tools-normalizer.js'
import { calculateEquivalentCost } from './pricing.js'
import {
  clampInt,
  daysKey,
  normalizeLocalGatewayConfig,
  gatewayTokenHash,
  publicToken,
  normalizeTokenInput,
  normalizeUsage,
  mapOpenAiFinish,
  mapAnthropicStop,
  flattenSystem,
  normalizeOpenAiMessages,
  normalizeAnthropicMessages,
  writeJsonResponse,
  gatewayError,
  sanitizeGatewayError,
} from './local-gateway-protocol.js'
import { GatewayActivity, buildActivitySnapshot } from './gateway-activity.js'
import { normalizeResponsesInput, countGatewayTokens, buildResponsesResponse } from './local-gateway-responses.js'
import { streamGatewayOptions } from './local-gateway-stream.js'
export { GATEWAY_DEFAULTS, normalizeLocalGatewayConfig, gatewayTokenHash } from './local-gateway-protocol.js'
const MAX_BODY_BYTES = 4 * 1024 * 1024
export class LocalGateway {
  constructor(deps = {}) {
    this.deps = deps
    this.live = typeof deps.live === 'function' ? deps.live : () => ({})
    this.adapter = deps.adapter || null
    this.logger = deps.logger || null
    this.now = typeof deps.now === 'function' ? deps.now : () => Date.now()
    this.config = normalizeLocalGatewayConfig({})
    this.tokens = new Map()
    this.tokenStats = new Map()
    this.activity = new GatewayActivity({ now: this.now })
    this.server = null
    this.starting = null
    this.state = 'disabled'
    this.error = null
    this.startedAt = 0
    this.active = 0
    this.totalRequests = 0
    this.totalErrors = 0
    this.controllers = new Set()
  }
  configure(raw) {
    const cfg = normalizeLocalGatewayConfig(raw)
    this.config = cfg
    for (const row of cfg.tokens) {
      if (!row || !row.id || !row.hash) continue
      if (!this.tokens.has(String(row.id))) {
        this.tokens.set(String(row.id), {
          id: String(row.id),
          name: String(row.name || ''),
          preset: String(row.preset || ''),
          provider: String(row.provider || ''),
          model: String(row.model || ''),
          maxDailyUsd: Number(row.maxDailyUsd) || 0,
          allowedModels: Array.isArray(row.allowedModels) ? row.allowedModels.map(String) : [],
          rpm: Number(row.rpm) || 0,
          tpm: Number(row.tpm) || 0,
          hash: String(row.hash),
          createdAt: Number(row.createdAt) || this.now(),
          revokedAt: row.revokedAt || null,
          pausedAt: row.pausedAt || null,
        })
      }
    }
    if (!cfg.enabled) {
      this.stop().catch((err) => ignoreError('local-gateway.js: stop on disable', err))
    } else if (!this.server && !this.starting) {
      this.start().catch((err) => ignoreError('local-gateway.js: auto start', err))
    }
    return cfg
  }
  async start() {
    if (!this.config.enabled) {
      this.state = 'disabled'
      return this.status()
    }
    if (this.server) return this.status()
    if (this.starting) return this.starting
    const host = this.config.host
    if (!isLoopback(host) && !(this.config.allowNonLoopback && this.config.requireAuth)) {
      this.state = 'degraded'
      this.error = { code: 'INSECURE_BIND', message: 'non-loopback bind requires allowNonLoopback=true and requireAuth=true' }
      if (this.logger && this.logger.warn) this.logger.warn('[dsh-subscriptions] local gateway refused non-loopback bind: ' + host)
      return this.status()
    }
    const server = http.createServer((req, res) => {
      this._handle(req, res).catch((err) => {
        this.totalErrors += 1
        const safe = sanitizeGatewayError(err)
        if (!res.headersSent) writeJsonResponse(res, safe.status, { error: { code: safe.code, message: safe.message, type: 'gateway_error' } })
        else if (!res.writableEnded) {
          try { res.end() } catch (endErr) { ignoreError('local-gateway.js: close after error', endErr) }
        }
      })
    })
    server.on('error', (err) => {
      this.error = { code: String((err && err.code) || 'LISTEN_ERROR'), message: sanitizeGatewayError(err).message }
      this.state = 'degraded'
      if (this.server === server) this.server = null
      if (this.logger && this.logger.warn) this.logger.warn('[dsh-subscriptions] local gateway listener error: ' + this.error.message)
    })
    this.starting = new Promise((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        this.starting = null
        resolve(this.status())
      }
      server.once('error', finish)
      server.listen(this.config.port, host, () => {
        this.server = server
        this.state = 'running'
        this.error = null
        this.startedAt = this.now()
        finish()
      })
    })
    return this.starting
  }
  async stop() {
    if (!this.server) {
      if (this.state === 'running') this.state = 'disabled'
      else if (!this.config.enabled) this.state = 'disabled'
      return this.status()
    }
    const server = this.server
    this.server = null
    for (const controller of this.controllers) {
      try { controller.abort() } catch (err) { ignoreError('local-gateway.js: abort on stop', err) }
    }
    this.controllers.clear()
    await new Promise((resolve) => {
      try {
        if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections()
        server.close(() => resolve())
      } catch (err) {
        ignoreError('local-gateway.js: close server', err)
        resolve()
      }
    })
    this.state = 'disabled'
    return this.status()
  }
  dispose() {
    return this.stop()
  }
  createToken(input) {
    const parsed = normalizeTokenInput(input, this.now())
    if (!parsed.ok) return { ok: false, error: parsed.error }
    const id = 'tok_' + randomBytes(8).toString('hex')
    const secret = 'dshgw_' + randomBytes(24).toString('base64url')
    const record = { id, hash: gatewayTokenHash(secret), ...parsed.value, name: parsed.value.name, pausedAt: null }
    this.tokens.set(id, record)
    return { ok: true, token: secret, record: publicToken(record) }
  }
  revokeToken(id) {
    const key = String(id || '').trim()
    const record = this.tokens.get(key)
    if (!record) return false
    record.revokedAt = this.now()
    return true
  }
  setTokenPaused(id, paused) {
    const record = this.tokens.get(String(id || '').trim())
    if (!record || record.revokedAt) return false
    record.pausedAt = paused ? this.now() : null
    return true
  }
  listTokens() {
    return [...this.tokens.values()].map(publicToken)
  }
  _authenticate(req) {
    const headers = req.headers || {}
    let supplied = ''
    const auth = String(headers.authorization || '')
    if (/^Bearer\s+/i.test(auth)) supplied = auth.replace(/^Bearer\s+/i, '').trim()
    if (!supplied && headers['x-api-key']) supplied = String(headers['x-api-key']).trim()
    if (!supplied) {
      if (!this.config.requireAuth) return { ok: true, token: null, clientId: 'anonymous' }
      return { ok: false, error: gatewayError(401, 'invalid_api_key', 'missing API key') }
    }
    const candidate = Buffer.from(gatewayTokenHash(supplied), 'hex')
    let match = null
    for (const record of this.tokens.values()) {
      if (!record.hash || record.revokedAt) continue
      const expected = Buffer.from(record.hash, 'hex')
      if (expected.length !== candidate.length) continue
      if (timingSafeEqual(expected, candidate)) { match = record; break }
    }
    if (!match) return { ok: false, error: gatewayError(401, 'invalid_api_key', 'invalid or revoked API key') }
    if (match.pausedAt) return { ok: false, error: gatewayError(403, 'token_paused', 'API key is paused') }
    return { ok: true, token: match, clientId: match.id }
  }
  _statsFor(clientId) {
    const key = String(clientId || 'anonymous')
    let row = this.tokenStats.get(key)
    if (!row) {
      row = { clientId: key, requests: 0, errors: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, lastUsedAt: 0, rpmHits: [], tpmHits: [] }
      this.tokenStats.set(key, row)
    }
    return row
  }
  _checkTokenLimits(token, model) {
    if (!token) return
    if (Array.isArray(token.allowedModels) && token.allowedModels.length && !token.allowedModels.includes(model)) {
      throw gatewayError(403, 'model_not_allowed', 'model is not allowed for this token')
    }
    const now = this.now()
    const stats = this._statsFor(token.id)
    if (token.rpm > 0) {
      stats.rpmHits = stats.rpmHits.filter((ts) => now - ts < 60000)
      if (stats.rpmHits.length >= token.rpm) throw gatewayError(429, 'rate_limit_exceeded', 'token requests-per-minute limit exceeded')
    }
    if (token.tpm > 0) {
      stats.tpmHits = stats.tpmHits.filter((row) => now - row.ts < 60000)
      const used = stats.tpmHits.reduce((sum, row) => sum + (Number(row.tokens) || 0), 0)
      if (used >= token.tpm) throw gatewayError(429, 'rate_limit_exceeded', 'token tokens-per-minute limit exceeded')
    }
    if (token.maxDailyUsd > 0) {
      const day = daysKey(now)
      if (token._spentDay !== day) { token._spentDay = day; token._spentUsd = 0 }
      if ((token._spentUsd || 0) >= token.maxDailyUsd) throw gatewayError(402, 'daily_budget_exceeded', 'token daily spend limit exceeded')
    }
  }
  _recordUsage(token, clientId, model, usage) {
    const stats = this._statsFor(token ? token.id : clientId)
    const normalized = normalizeUsage(usage)
    stats.inputTokens += normalized.input
    stats.outputTokens += normalized.output
    stats.totalTokens += normalized.total
    stats.lastUsedAt = this.now()
    const cost = calculateEquivalentCost(normalized.input, normalized.output, normalized.cacheRead, model)
    stats.costUsd = Math.round(((stats.costUsd || 0) + cost) * 1000000) / 1000000
    if (token) {
      const day = daysKey(this.now())
      if (token._spentDay !== day) { token._spentDay = day; token._spentUsd = 0 }
      token._spentUsd = Math.round(((token._spentUsd || 0) + cost) * 100000) / 100000
    }
    stats.rpmHits = stats.rpmHits.filter((ts) => this.now() - ts < 60000)
    stats.rpmHits.push(this.now())
    stats.tpmHits = stats.tpmHits.filter((row) => this.now() - row.ts < 60000)
    stats.tpmHits.push({ ts: this.now(), tokens: normalized.total })
    return { ...normalized, costUsd: cost }
  }
  async _providerCandidates() {
    const cfg = this.live() || {}
    const out = []
    for (const slot of Array.isArray(cfg.slots) ? cfg.slots : []) {
      if (!slot || !slot.provider || slot.enabled === false) continue
      if (!out.includes(slot.provider)) out.push(slot.provider)
    }
    return out
  }
  async _providerModels(provider) {
    if (!isProvider(provider) || !this.adapter || typeof this.adapter.listModels !== 'function') return []
    try {
      const models = await this.adapter.listModels(provider)
      return Array.isArray(models) ? models : []
    } catch (err) {
      ignoreError('local-gateway.js: list models failed', err)
      return []
    }
  }
  async _resolveRoute(body, token) {
    const cfg = this.live() || {}
    const presets = Array.isArray(cfg.routingPresets) ? cfg.routingPresets : []
    const preset = findPreset(presets, (token && token.preset) || this.config.defaultPreset)
    const rawRequested = String(body.model || '').trim()
    let model = rawRequested
    let provider = String(body.provider || (token && token.provider) || '').trim().toLowerCase()
    if (provider && !isProvider(provider)) throw gatewayError(400, 'unknown_provider', 'unknown provider: ' + provider)
    if (rawRequested && rawRequested.includes(':')) {
      const pos = rawRequested.indexOf(':')
      const prefix = rawRequested.slice(0, pos).toLowerCase()
      if (isProvider(prefix)) { provider = prefix; model = rawRequested.slice(pos + 1) }
    }
    if (!model && preset && preset.model) model = String(preset.model)
    if (!model && token && token.model) model = token.model
    if (!provider && preset && preset.provider && (!rawRequested || rawRequested === preset.model || rawRequested === 'auto')) provider = preset.provider
    if (!provider) {
      const candidates = await this._providerCandidates()
      for (const candidate of candidates) {
        const models = await this._providerModels(candidate)
        if (models.some((row) => row && (row.id === model || row.slug === model || row.name === model || String(row.id || '') === model))) {
          provider = candidate
          break
        }
      }
    }
    if (!provider && model) {
      const candidates = await this._providerCandidates()
      if (candidates.length) provider = candidates[0]
    }
    if (!provider) {
      const candidates = await this._providerCandidates()
      provider = candidates[0] || ''
    }
    if (!provider) throw gatewayError(400, 'model_not_found', 'no configured provider can serve this model')
    if (!model) {
      const models = await this._providerModels(provider)
      const first = models.find((row) => row && (row.id || row.slug || row.name))
      if (first) model = String(first.id || first.slug || first.name)
    }
    if (!model && preset && preset.model) model = String(preset.model)
    if (!model) throw gatewayError(400, 'model_required', 'model is required')
    if (!isProvider(provider)) throw gatewayError(400, 'unknown_provider', 'unknown provider: ' + provider)
    return {
      provider,
      model,
      preset,
      reasoningEffort: String(body.reasoning_effort || body.reasoningEffort || (body.reasoning && body.reasoning.effort) || (preset && preset.effort) || '').trim() || undefined,
    }
  }
  async _handle(req, res) {
    const url = new URL(String(req.url || '/'), 'http://localhost')
    const path = url.pathname
    const endpoint = path === '/v1/models' ? 'models'
      : path === '/v1/chat/completions' ? 'chat.completions'
        : path === '/v1/messages' ? 'messages'
          : path === '/v1/responses' ? 'responses'
            : path === '/v1/messages/count_tokens' ? 'messages.count_tokens' : ''
    if (!endpoint) {
      writeJsonResponse(res, 404, { error: { code: 'not_found', message: 'unknown gateway endpoint', type: 'invalid_request_error' } })
      return
    }
    const auth = this._authenticate(req)
    if (!auth.ok) {
      const safe = sanitizeGatewayError(auth.error)
      writeJsonResponse(res, safe.status, { error: { code: safe.code, message: safe.message, type: 'authentication_error' } })
      return
    }
    if (endpoint === 'models') {
      if (req.method !== 'GET') {
        writeJsonResponse(res, 405, { error: { code: 'method_not_allowed', message: 'GET only', type: 'invalid_request_error' } })
        return
      }
      await this._handleModels(req, res, auth)
      return
    }
    if (req.method !== 'POST') {
      writeJsonResponse(res, 405, { error: { code: 'method_not_allowed', message: 'POST only', type: 'invalid_request_error' } })
      return
    }
    let body
    try {
      body = await this._readJson(req)
    } catch (err) {
      const safe = sanitizeGatewayError(err)
      writeJsonResponse(res, safe.status, { error: { code: safe.code, message: safe.message, type: 'invalid_request_error' } })
      return
    }
    if (this.active >= this.config.maxConcurrentRequests) {
      writeJsonResponse(res, 429, { error: { code: 'gateway_busy', message: 'max concurrent gateway requests reached', type: 'rate_limit_error' } })
      return
    }
    this.active += 1
    this.totalRequests += 1
    const stats = this._statsFor(auth.clientId)
    stats.requests += 1
    stats.lastUsedAt = this.now()
    const controller = new AbortController()
    this.controllers.add(controller)
    const handle = this.activity.begin({ endpoint, clientId: auth.clientId, tokenName: auth.token && auth.token.name })
    const meta = { endpoint }
    auth._meta = meta
    let closed = false
    const abort = () => {
      if (closed) return
      closed = true
      try { controller.abort() } catch (err) { ignoreError('local-gateway.js: client abort', err) }
    }
    req.on('aborted', abort)
    res.on('close', () => { if (!res.writableEnded) abort() })
    let caught = null
    try {
      if (endpoint === 'chat.completions') await this._handleOpenAi(req, res, body, auth, controller.signal)
      else if (endpoint === 'messages') await this._handleAnthropic(req, res, body, auth, controller.signal)
      else if (endpoint === 'responses') await this._handleResponses(req, res, body, auth, controller.signal)
      else await this._handleCountTokens(res, body, auth)
    } catch (err) {
      stats.errors += 1
      this.totalErrors += 1
      const safe = sanitizeGatewayError(err)
      caught = safe
      if (!res.headersSent) {
        writeJsonResponse(res, safe.status, { error: { code: safe.code, message: safe.message, type: 'gateway_error' } })
      } else if (!res.writableEnded) {
        ignoreError('local-gateway.js: stream error after headers', err)
        try { res.end() } catch (endErr) { ignoreError('local-gateway.js: close stream after error', endErr) }
      }
    } finally {
      this.activity.record(handle, {
        status: caught ? caught.status : 200,
        ok: !caught,
        error: caught,
        model: meta.model || String(body.model || ''),
        provider: meta.provider || '',
        ttftMs: meta.ttftMs,
        usage: meta.usage,
        costUsd: meta.costUsd || 0,
      }, this)
      this.controllers.delete(controller)
      this.active = Math.max(0, this.active - 1)
    }
  }
  _readJson(req) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > MAX_BODY_BYTES) {
          const err = gatewayError(413, 'body_too_large', 'request body too large')
          reject(err)
          try { req.destroy() } catch (destroyErr) { ignoreError('local-gateway.js: destroy oversized request', destroyErr) }
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8').trim()
        if (!text) { resolve({}); return }
        try {
          const parsed = JSON.parse(text)
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) reject(gatewayError(400, 'invalid_json', 'body must be a JSON object'))
          else resolve(parsed)
        } catch {
          reject(gatewayError(400, 'invalid_json', 'invalid JSON body'))
        }
      })
      req.on('error', (err) => reject(gatewayError(400, 'bad_request', String(err && err.message || err))))
    })
  }
  async _handleModels(req, res, auth) {
    const token = auth.token
    const providers = await this._providerCandidates()
    const seen = new Set()
    const data = []
    for (const provider of providers) {
      const models = await this._providerModels(provider)
      for (const row of models) {
        if (!row) continue
        const id = typeof row === 'string' ? row : String(row.id || row.slug || row.name || '')
        if (!id || seen.has(provider + ':' + id)) continue
        if (token && Array.isArray(token.allowedModels) && token.allowedModels.length && !token.allowedModels.includes(id)) continue
        seen.add(provider + ':' + id)
        data.push({
          id,
          object: 'model',
          created: Number(row.created || 0) || 0,
          owned_by: provider,
          provider,
          ...(row.name && row.name !== id ? { name: String(row.name) } : {}),
          ...(row.contextWindow ? { context_window: Number(row.contextWindow) } : {}),
        })
      }
    }
    writeJsonResponse(res, 200, { object: 'list', data })
  }
  _baseOptions(body, auth, route, format, signal) {
    const clientId = auth.clientId
    const isAnthropic = format === 'anthropic'
    const isResponses = format === 'responses'
    const system = isAnthropic
      ? flattenSystem(body.system)
      : isResponses
        ? flattenSystem(body.instructions ?? body.system ?? '')
        : (typeof body.system === 'string' ? body.system : '')
    const messages = isAnthropic
      ? normalizeAnthropicMessages(body.messages)
      : isResponses ? normalizeResponsesInput(body.input) : normalizeOpenAiMessages(body.messages)
    if (!messages) throw gatewayError(400, 'invalid_request_error', isResponses ? 'input must be a string or array' : 'messages must be an array')
    const rawMax = body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens ?? body.maxTokens
    const maxTokens = rawMax == null ? undefined : clampInt(rawMax, 4096, 1, 200000)
    const tools = normalizeTools(Array.isArray(body.tools) ? body.tools : undefined)
    return {
      provider: route.provider,
      model: route.model,
      messages,
      ...(system ? { system } : {}),
      ...(tools ? { tools } : {}),
      ...(maxTokens ? { maxTokens } : {}),
      ...(body.temperature != null && Number.isFinite(Number(body.temperature)) ? { temperature: Number(body.temperature) } : {}),
      ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
      ...(body.thinking && body.thinking.budget_tokens ? { thinkingBudget: clampInt(body.thinking.budget_tokens, 1024, 128, 100000) } : {}),
      sessionId: 'gateway:' + clientId,
      clientId,
      lane: 'interactive',
      signal,
    }
  }
  _streamOptions(options, auth, route, res, format, body) {
    return streamGatewayOptions(this, options, auth, route, res, format, body)
  }
  async _handleOpenAi(req, res, body, auth, signal) {
    const route = await this._resolveRoute(body, auth.token)
    this._checkTokenLimits(auth.token, route.model)
    const options = this._baseOptions(body, auth, route, 'openai', signal)
    const result = await this._streamOptions(options, auth, route, res, 'openai', body)
    if (body.stream === true || result.aborted) return
    if (result.error) throw gatewayError(result.error.status, result.error.code, result.error.message)
    const message = { role: 'assistant', content: result.text || (result.toolCalls.length ? null : '') }
    if (result.reasoning) message.reasoning_content = result.reasoning
    if (result.toolCalls.length) {
      message.tool_calls = result.toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: call.arguments },
      }))
    }
    writeJsonResponse(res, 200, {
      id: result.id,
      object: 'chat.completion',
      created: Math.floor(this.now() / 1000),
      model: result.model,
      choices: [{
        index: 0,
        message,
        finish_reason: mapOpenAiFinish(result.finishKind),
      }],
      usage: {
        prompt_tokens: result.usage.input,
        completion_tokens: result.usage.output,
        total_tokens: result.usage.total,
      },
    })
  }
  async _handleResponses(req, res, body, auth, signal) {
    const route = await this._resolveRoute(body, auth.token)
    this._checkTokenLimits(auth.token, route.model)
    const options = this._baseOptions(body, auth, route, 'responses', signal)
    const result = await this._streamOptions(options, auth, route, res, 'responses', body)
    if (body.stream === true || result.aborted) return
    if (result.error) throw gatewayError(result.error.status, result.error.code, result.error.message)
    writeJsonResponse(res, 200, buildResponsesResponse(result, {
      createdAt: Math.floor(this.now() / 1000),
      request: body,
    }))
  }
  async _handleAnthropic(req, res, body, auth, signal) {
    const route = await this._resolveRoute(body, auth.token)
    this._checkTokenLimits(auth.token, route.model)
    const options = this._baseOptions(body, auth, route, 'anthropic', signal)
    const result = await this._streamOptions(options, auth, route, res, 'anthropic', body)
    if (body.stream === true || result.aborted) return
    if (result.error) throw gatewayError(result.error.status, result.error.code, result.error.message)
    const content = []
    for (const block of result.blocks || []) {
      if (block.type === 'text' && block.text) content.push({ type: 'text', text: block.text })
      else if (block.type === 'thinking' && block.thinking) content.push({ type: 'thinking', thinking: block.thinking })
      else if (block.type === 'tool') {
        content.push({ type: 'tool_use', id: block.id || ('toolu_' + block.index), name: block.name || 'tool', input: safeJsonObject(block.args) })
      }
    }
    if (!content.length && result.text) content.push({ type: 'text', text: result.text })
    if (!content.length && result.reasoning) content.push({ type: 'thinking', thinking: result.reasoning })
    for (const call of result.toolCalls) {
      if (!content.some((row) => row.type === 'tool_use' && row.id === call.id)) {
        content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.input })
      }
    }
    writeJsonResponse(res, 200, {
      id: result.id,
      type: 'message',
      role: 'assistant',
      model: result.model,
      content: content.length ? content : [{ type: 'text', text: '' }],
      stop_reason: mapAnthropicStop(result.finishKind, result.toolCalls.length > 0),
      stop_sequence: null,
      usage: { input_tokens: result.usage.input, output_tokens: result.usage.output },
    })
  }
  async _handleCountTokens(res, body, auth) {
    const route = await this._resolveRoute(body, auth.token)
    this._checkTokenLimits(auth.token, route.model)
    const count = countGatewayTokens(body)
    if (count == null) throw gatewayError(400, 'invalid_request_error', 'messages or input is required')
    if (auth._meta) {
      auth._meta.model = route.model
      auth._meta.provider = route.provider
      auth._meta.usage = { input: count, output: 0, total: count }
    }
    writeJsonResponse(res, 200, { input_tokens: count })
  }
  status() {
    const clients = {}
    for (const row of this.tokenStats.values()) {
      clients[row.clientId] = {
        clientId: row.clientId,
        requests: row.requests,
        errors: row.errors,
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
        totalTokens: row.totalTokens,
        costUsd: row.costUsd || 0,
        lastUsedAt: row.lastUsedAt,
      }
    }
    const address = this.server && typeof this.server.address === 'function' ? this.server.address() : null
    return {
      enabled: this.config.enabled,
      status: this.state,
      host: this.config.host,
      port: this.config.port,
      address: address && typeof address === 'object' ? { host: address.address, port: address.port } : null,
      requireAuth: this.config.requireAuth,
      defaultPreset: this.config.defaultPreset,
      maxConcurrentRequests: this.config.maxConcurrentRequests,
      allowNonLoopback: this.config.allowNonLoopback,
      activeConnections: this.active,
      totalRequests: this.totalRequests,
      totalErrors: this.totalErrors,
      startedAt: this.startedAt,
      error: this.error,
      tokens: this.listTokens(),
      clients,
    }
  }
  activitySnapshot(options = {}) {
    return buildActivitySnapshot({
      activity: this.activity,
      tokens: this.tokens,
      tokenStats: this.tokenStats,
      options,
      now: this.now,
    })
  }
}

function safeJsonObject(text) {
  try { return text ? JSON.parse(text) : {} } catch { return {} }
}
