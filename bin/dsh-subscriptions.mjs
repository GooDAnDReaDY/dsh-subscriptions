#!/usr/bin/env node
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { formatWeeklyReport } from '../lib/weekly-report.js'

export function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv.slice() : []
  let command = args.shift() || 'status'
  const leadingHelp = command === '--help' || command === '-h'
  if (leadingHelp) command = 'status'
  const options = {
    command, csv: false, json: false, once: false, type: 'accounts', sessionId: '', mode: 'fast', help: leadingHelp,
    setKey: '', setValue: '', packAction: '', packFile: '', vaultAction: '', vaultArg: '',
    provider: '', index: 1, method: 'browser', wait: true, timeoutSec: 300,
  }
  if (command === 'simulate') {
    Object.assign(options, {
      model: '', contextTokens: null, hasTools: false, hasImages: false,
      atTime: '', preset: '', taskType: '', overrides: [],
    })
  }
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--csv') options.csv = true
    else if (arg === '--json') options.json = true
    else if (arg === '--once') options.once = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--type') options.type = args[++i] || 'accounts'
    else if (arg === '--session') options.sessionId = args[++i] || ''
    else if (arg === '--index') options.index = Number(args[++i] || 1)
    else if (arg === '--device') options.method = 'device'
    else if (arg === '--browser') options.method = 'browser'
    else if (arg === '--no-wait') options.wait = false
    else if (arg === '--timeout') options.timeoutSec = Number(args[++i] || 300)
    else if (arg === '--model') options.model = args[++i] || ''
    else if (arg === '--provider') options.provider = args[++i] || ''
    else if (arg === '--context-tokens') options.contextTokens = Number(args[++i] || 0)
    else if (arg === '--has-tools') options.hasTools = true
    else if (arg === '--has-images') options.hasImages = true
    else if (arg === '--at-time') options.atTime = args[++i] || ''
    else if (arg === '--preset') options.preset = args[++i] || ''
    else if (arg === '--task-type') options.taskType = args[++i] || ''
    else if (arg === '--override') (options.overrides || (options.overrides = [])).push(args[++i] || '')
    else if (command === 'login' && !options.provider && !arg.startsWith('-')) options.provider = arg
    else if (command === 'set' && !options.setKey) options.setKey = arg
    else if (command === 'set') options.setValue = arg
    else if (command === 'packs' && (arg === 'add' || arg === 'catalog')) options.packAction = arg
    else if (command === 'packs' && options.packAction === 'add' && !options.packFile) options.packFile = arg
    else if (command === 'vault' && !options.vaultAction) options.vaultAction = arg
    else if (command === 'vault' && !options.vaultArg) options.vaultArg = arg
    else if (command === 'fast' && !options.sessionId) options.sessionId = arg
    else if (command === 'fast') options.mode = arg === 'standard' || arg === 'off' ? 'standard' : 'fast'
  }
  return options
}

export function parseConfigValue(raw) {
  if (raw === 'true') return true
  if (raw === 'false') return false
  if (raw === 'null') return null
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return Number(raw)
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try { return JSON.parse(raw) } catch { throw new Error('value is not valid JSON: ' + raw) }
  }
  return raw
}

export function setNested(target, path, value) {
  const parts = String(path || '').split('.').filter(Boolean)
  if (!parts.length) throw new Error('set requires a dot path, for example rotationStrategy')
  for (const part of parts) {
    if (part === '__proto__' || part === 'constructor' || part === 'prototype') throw new Error('unsafe path: ' + path)
  }
  let cursor = target
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i]
    if (!cursor[key] || typeof cursor[key] !== 'object' || Array.isArray(cursor[key])) cursor[key] = {}
    cursor = cursor[key]
  }
  cursor[parts[parts.length - 1]] = value
  return target
}

export function buildRequest(options, env = process.env) {
  const base = String(env.DSH_SUBS_URL || 'http://127.0.0.1:3080/dsh-subscriptions').replace(/\/$/, '')
  const headers = { Accept: 'application/json' }
  if (env.DSH_AUTH_TOKEN) headers.Authorization = 'Bearer ' + env.DSH_AUTH_TOKEN
  if (options.command === 'status') return { url: base + '/status', init: { method: 'GET', headers } }
  if (options.command === 'usage') {
    const params = new URLSearchParams({ type: options.type || 'accounts', format: options.csv ? 'csv' : 'json' })
    return { url: base + '/usage?' + params.toString(), init: { method: 'GET', headers } }
  }
  if (options.command === 'fast') {
    if (!options.sessionId) throw new Error('fast requires a session id: dsh-subscriptions fast <session> [fast|standard]')
    headers['Content-Type'] = 'application/json'
    return {
      url: base + '/speed',
      init: { method: 'POST', headers, body: JSON.stringify({ sessionId: options.sessionId, mode: options.mode || 'fast' }) },
    }
  }
  if (options.command === 'config') return { url: base + '/config', init: { method: 'GET', headers } }
  if (options.command === 'simulate') {
    /** @type {any} */
    const body = {
      ...(options.model ? { model: options.model } : {}),
      ...(options.provider ? { provider: options.provider } : {}),
      ...(options.preset ? { preset: options.preset } : {}),
      ...(options.taskType ? { taskType: options.taskType } : {}),
      ...(options.contextTokens != null && Number.isFinite(Number(options.contextTokens)) ? { contextTokens: Number(options.contextTokens) } : {}),
      ...(options.atTime ? { atTime: options.atTime } : {}),
      ...(options.hasTools ? { hasTools: true } : {}),
      ...(options.hasImages ? { hasImages: true } : {}),
    }
    const overrides = {}
    for (const raw of options.overrides || []) {
      const text = String(raw || '')
      const sep = text.indexOf('=')
      const sep2 = sep < 0 ? text.indexOf(':') : sep
      if (sep2 <= 0) continue
      overrides[text.slice(0, sep2)] = text.slice(sep2 + 1)
    }
    if (Object.keys(overrides).length) body.overrides = overrides
    return {
      url: base + '/routing/simulate',
      init: { method: 'POST', headers: loginHeaders(env, base, { json: true }), body: JSON.stringify(body) },
    }
  }
  if (options.command === 'report') return { url: base + '/analytics/weekly', init: { method: 'GET', headers } }
  if (options.command === 'sources') return { url: base + '/sources', init: { method: 'GET', headers } }
  if (options.command === 'packs' && options.packAction === 'catalog') {
    return { url: base + '/provider-packs/catalog', init: { method: 'GET', headers } }
  }
  if (options.command === 'packs') return { url: base + '/config', init: { method: 'GET', headers } }
  if (options.command === 'diagnostics') return { url: base + '/diagnostics', init: { method: 'GET', headers } }
  if (options.command === 'vault') {
    if (options.vaultAction === 'restore') {
      return { url: base + '/vault/snapshots/restore', init: { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: options.vaultArg }) } }
    }
    if (options.vaultAction === 'snapshot') {
      return { url: base + '/vault/snapshots', init: { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ label: options.vaultArg || 'manual' }) } }
    }
    return { url: base + '/vault/snapshots', init: { method: 'GET', headers } }
  }
  throw new Error('unknown command: ' + options.command)
}

function cliBaseUrl(env = process.env) {
  return String(env.DSH_SUBS_URL || 'http://127.0.0.1:3080/dsh-subscriptions').replace(/\/$/, '')
}

function loopbackOrigin(base) {
  try {
    const url = new URL(base)
    const host = url.hostname
    if (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]') return url.origin
  } catch { /* invalid base is reported by fetch */ }
  return ''
}

function loginHeaders(env, base, { json = false } = {}) {
  const headers = { Accept: 'application/json' }
  if (json) headers['Content-Type'] = 'application/json'
  if (env.DSH_AUTH_TOKEN) headers.Authorization = 'Bearer ' + env.DSH_AUTH_TOKEN
  else {
    // #1166: a local CLI request has no browser Origin. Send one for loopback
    // targets so the same-origin mutation gate accepts device-code POSTs; a
    // remote target still needs DSH_AUTH_TOKEN.
    const origin = loopbackOrigin(base)
    if (origin) headers.Origin = origin
  }
  return headers
}

export function normalizeLoginTarget(options) {
  const provider = String(options.provider || '').trim().toLowerCase()
  if (!provider) throw new Error('login requires a provider: dsh-subscriptions login <provider> [--device]')
  if (!/^[a-z0-9][a-z0-9-]*$/.test(provider)) throw new Error('invalid provider name: ' + options.provider)
  const rawIndex = options.index === undefined || options.index === null || options.index === '' ? 1 : options.index
  const index = Number(rawIndex)
  if (!Number.isInteger(index) || index < 1 || index > 99) throw new Error('--index must be an integer between 1 and 99')
  const method = options.method === 'device' ? 'device' : 'browser'
  return { provider, index, method }
}

export function buildLoginStartRequest(options, env = process.env) {
  const target = normalizeLoginTarget(options)
  const base = cliBaseUrl(env)
  if (target.method === 'device') {
    return {
      url: base + '/oauth/device/start',
      init: { method: 'POST', headers: loginHeaders(env, base, { json: true }), body: JSON.stringify({ provider: target.provider, index: target.index }) },
      target,
    }
  }
  const params = new URLSearchParams({ provider: target.provider, index: String(target.index) })
  return { url: base + '/oauth/start?' + params.toString(), init: { method: 'GET', headers: loginHeaders(env, base) }, target }
}

export function buildLoginPollRequest(state, env = process.env) {
  const base = cliBaseUrl(env)
  return {
    url: base + '/oauth/device/poll',
    init: { method: 'POST', headers: loginHeaders(env, base, { json: true }), body: JSON.stringify({ state }) },
  }
}

export function buildLoginStatusRequest(env = process.env) {
  const base = cliBaseUrl(env)
  return { url: base + '/status', init: { method: 'GET', headers: loginHeaders(env, base) } }
}

export function loginConfigured(status, provider, index) {
  const accounts = Array.isArray(status && status.accounts) ? status.accounts : []
  return accounts.some((account) => account
    && String(account.provider) === provider
    && Number(account.index) === Number(index)
    && Boolean(account.configured))
}

function loginPayload(target, extra = {}) {
  return { ok: true, provider: target.provider, index: target.index, method: target.method, ...extra }
}

function parseLoginResponse(text, url) {
  try {
    return JSON.parse(text || '{}')
  } catch {
    throw new Error('invalid login response from ' + url)
  }
}

async function runLogin(options, env, fetchImpl, sleepImpl, io) {
  const target = normalizeLoginTarget(options)
  const timeoutSec = Number(options.timeoutSec)
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) throw new Error('--timeout must be a positive number of seconds')
  const start = buildLoginStartRequest(options, env)
  const started = await fetchImpl(start.url, start.init)
  const startText = await started.text()
  if (!started.ok) throw new Error('HTTP ' + started.status + ': ' + startText.slice(0, 500))
  const payload = parseLoginResponse(startText, start.url)
  const json = Boolean(options.json)
  const wait = options.wait && !json
  if (target.method === 'device') {
    return waitForDeviceLogin(payload, target, { env, fetchImpl, sleepImpl, io, timeoutSec, wait, json })
  }
  return waitForBrowserLogin(payload, target, { env, fetchImpl, sleepImpl, io, timeoutSec, wait, json })
}

async function waitForDeviceLogin(payload, target, { env, fetchImpl, sleepImpl, io, timeoutSec, wait, json }) {
  const userCode = String(payload.userCode || '')
  const authUrl = String(payload.authUrl || '')
  if (!payload.state || !userCode || !authUrl) {
    throw new Error('device login is not available for ' + target.provider + '; try --browser')
  }
  const lines = ['Open ' + authUrl, 'Enter code: ' + userCode]
  if (!wait) {
    const login = loginPayload(target, { status: 'started', authUrl, userCode })
    return { text: json ? JSON.stringify(login) : lines.join('\n'), contentType: json ? 'application/json' : 'text/plain', login }
  }
  io.out.write(lines.join('\n') + '\n\n')
  let interval = Math.max(Number(payload.intervalMs) || 5000, 1000)
  const deadline = Date.now() + timeoutSec * 1000
  while (Date.now() < deadline) {
    await sleepImpl(interval)
    const request = buildLoginPollRequest(payload.state, env)
    const res = await fetchImpl(request.url, request.init)
    const text = await res.text()
    if (!res.ok) throw new Error('HTTP ' + res.status + ': ' + text.slice(0, 500))
    const result = parseLoginResponse(text, request.url)
    if (result.status === 'authorized') {
      const summary = 'Signed in ' + target.provider + ' #' + target.index + (result.label ? ' (' + result.label + ')' : '')
      return { text: summary, contentType: 'text/plain', login: loginPayload(target, { status: 'authorized', label: result.label || '' }) }
    }
    if (result.status === 'expired' || result.status === 'denied') throw new Error('device login ' + result.status + '; start again')
    if (result.status === 'slow_down') interval += 5000
  }
  throw new Error('login timed out after ' + timeoutSec + 's; the code may have expired')
}

async function waitForBrowserLogin(payload, target, { env, fetchImpl, sleepImpl, io, timeoutSec, wait, json }) {
  const authUrl = String(payload.url || '')
  if (!authUrl) throw new Error('login did not return an authorization URL')
  const lines = ['Open this URL to finish sign-in:', authUrl]
  const headless = payload.headless || {}
  if (headless.sshTunnelCommand) lines.push('Remote host? Forward the callback first: ' + headless.sshTunnelCommand)
  if (!wait) {
    const login = loginPayload(target, { status: 'started', authUrl })
    return { text: json ? JSON.stringify(login) : lines.join('\n'), contentType: json ? 'application/json' : 'text/plain', login }
  }
  io.out.write(lines.join('\n') + '\n\n')
  const statusRequest = buildLoginStatusRequest(env)
  const deadline = Date.now() + timeoutSec * 1000
  while (Date.now() < deadline) {
    await sleepImpl(2000)
    const res = await fetchImpl(statusRequest.url, statusRequest.init)
    const text = await res.text()
    if (!res.ok) throw new Error('HTTP ' + res.status + ': ' + text.slice(0, 500))
    const status = parseLoginResponse(text, statusRequest.url)
    if (loginConfigured(status, target.provider, target.index)) {
      return {
        text: 'Signed in ' + target.provider + ' #' + target.index,
        contentType: 'text/plain',
        login: loginPayload(target, { status: 'authorized' }),
      }
    }
  }
  throw new Error('login timed out after ' + timeoutSec + 's; finish sign-in in the browser and check with: dsh-subscriptions status')
}

export function doctorFailed(payload) {
  const diag = (payload && payload.diagnostics) || {}
  const report = diag.report || {}
  const errors = Array.isArray(report.recentErrors) ? report.recentErrors.length : 0
  const conflicts = Array.isArray(diag.conflicts) ? diag.conflicts.length : 0
  return errors > 0 || conflicts > 0
}

export function formatDoctor(payload) {
  const diag = (payload && payload.diagnostics) || {}
  const report = diag.report || {}
  const sources = (payload && payload.sources) || {}
  const errors = Array.isArray(report.recentErrors) ? report.recentErrors.length : 0
  const conflicts = Array.isArray(diag.conflicts) ? diag.conflicts.length : 0
  const kr = sources.keyRotation || {}
  const lines = []
  lines.push('doctor: ' + (doctorFailed(payload) ? 'degraded' : 'ok'))
  lines.push('errors: ' + errors + ' conflicts: ' + conflicts)
  lines.push('key-rotation: ' + (kr.available ? (kr.healthyKeys + '/' + kr.totalKeys + ' healthy keys') : ('unavailable' + (kr.reason ? ' (' + kr.reason + ')' : ''))))
  const snapshots = diag.vaultSnapshots || {}
  lines.push('snapshots: ' + (snapshots.count || 0) + ' (' + (snapshots.bytes || 0) + ' bytes)')
  for (const row of (sources.providers || [])) lines.push(row.provider + ': ' + (row.selected || 'none'))
  return lines.join('\n')
}

export function sanitizePack(pack) {
  if (!pack || typeof pack !== 'object') return pack
  const copy = JSON.parse(JSON.stringify(pack))
  if (copy.clientSecret) copy.clientSecret = '••••••'
  if (copy.headers && typeof copy.headers === 'object') {
    copy.headers = Object.fromEntries(Object.keys(copy.headers).map((key) => [key, '••••••']))
  }
  return copy
}

export function formatPacks(packs) {
  return JSON.stringify((Array.isArray(packs) ? packs : []).map(sanitizePack), null, 2) + '\\n'
}

export function renderTui(data, { color = false } = {}) {
  const health = (data && data.health) || {}
  const checks = health.checks || {}
  const sources = (data && data.sources) || {}
  const snapshots = (data && data.snapshots && data.snapshots.stats) || {}
  const accounts = Array.isArray(data && data.accounts) ? data.accounts : []
  const dim = (text) => color ? '\x1b[2m' + text + '\x1b[0m' : text
  const green = (text) => color ? '\x1b[32m' + text + '\x1b[0m' : text
  const red = (text) => color ? '\x1b[31m' + text + '\x1b[0m' : text
  const lines = []
  lines.push('DSH Subscriptions' + (health.version ? ' ' + health.version : '') + '  ' + (health.status === 'healthy' ? green('healthy') : red(health.status || 'unknown')))
  lines.push(dim('accounts: ' + (checks.connectedAccounts || 0) + ' configured · key-rotation: ' + (checks.keyRotation ? 'yes' : 'no') + ' · ollama: ' + (checks.ollama ? 'yes' : 'no') + ' · webhook: ' + (checks.webhook ? 'yes' : 'no')))
  lines.push('')
  lines.push('ACCOUNTS')
  for (const account of accounts) {
    if (!account || !account.provider) continue
    const usage = account.usagePercent == null ? '-' : Math.round(account.usagePercent) + '%'
    lines.push('  ' + String(account.provider).padEnd(14) + '#' + (account.index || 1) + '  ' + (account.configured ? green('ok') : dim('off')) + '  ' + usage)
  }
  lines.push('')
  lines.push('SOURCES')
  for (const row of (sources.providers || [])) lines.push('  ' + String(row.provider).padEnd(14) + (row.selected || dim('none')))
  lines.push('')
  lines.push('VAULT')
  lines.push('  snapshots: ' + (snapshots.count || 0) + ' · ' + (snapshots.bytes || 0) + ' bytes')
  lines.push('')
  lines.push(dim('r refresh · q quit'))
  return lines.join('\n')
}

export function formatSnapshotStatus(payload) {
  const stats = (payload && payload.stats) || {}
  return 'snapshots: ' + (stats.count || 0) + '  bytes: ' + (stats.bytes || 0) + '  path: ' + (stats.path || '-')
}

export function formatSnapshots(payload) {
  const rows = (payload && payload.snapshots) || []
  if (!rows.length) return 'no vault snapshots'
  return rows.map((s) => s.id + '  ' + s.createdAt + '  ' + (s.label || '-') + '  ' + s.slotCount + ' slots').join('\n')
}

export function mergeProviderPack(packs, pack) {
  const list = (Array.isArray(packs) ? packs : []).filter((p) => p && p.id !== pack.id)
  return [...list, pack]
}

export function buildValidatePackRequest(pack, env = process.env) {
  const base = String(env.DSH_SUBS_URL || 'http://127.0.0.1:3080/dsh-subscriptions').replace(/\/$/, '')
  const headers = { Accept: 'application/json', 'Content-Type': 'application/json' }
  if (env.DSH_AUTH_TOKEN) headers.Authorization = 'Bearer ' + env.DSH_AUTH_TOKEN
  return { url: base + '/provider-packs/validate', init: { method: 'POST', headers, body: JSON.stringify({ pack }) } }
}

export function formatSimulation(result) {
  const out = result && typeof result === 'object' ? result : {}
  const lines = []
  if (out.selected) {
    const s = out.selected
    lines.push('selected: ' + s.provider + ' ' + s.ref + ' · ' + s.model + (s.reason ? ' (' + s.reason + ')' : ''))
  } else {
    lines.push('selected: none')
  }
  const chain = Array.isArray(out.fallbackChain) ? out.fallbackChain : []
  if (chain.length) {
    lines.push('fallback: ' + chain.map((row) => row.provider + (row.model ? ':' + row.model : '')).join(' -> '))
  } else {
    lines.push('fallback: none')
  }
  const rules = Array.isArray(out.matchedRules) ? out.matchedRules : []
  if (rules.length) lines.push('rules: ' + rules.map((rule) => rule.type + (rule.id ? ':' + rule.id : (rule.account ? ':' + rule.account : ''))).join(', '))
  const candidates = Array.isArray(out.candidates) ? out.candidates : []
  for (const row of candidates) {
    const status = row.eligible ? 'eligible score=' + row.score : 'excluded: ' + row.excludedReason
    lines.push('  ' + String(row.ref || '').padEnd(18) + ' ' + (row.provider || '').padEnd(10) + ' ' + status)
  }
  return lines.join('\n')
}

export function formatSources(payload) {
  const lines = []
  const kr = payload && payload.keyRotation
  lines.push('key-rotation: ' + (kr && kr.available ? (kr.healthyKeys + '/' + kr.totalKeys + ' healthy keys') : ('unavailable' + (kr && kr.reason ? ' (' + kr.reason + ')' : ''))))
  for (const row of ((payload && payload.providers) || [])) {
    const availability = (row.candidates || []).map((c) => c.source + '=' + (c.available ? 'yes' : 'no')).join(' ')
    lines.push(row.provider + ': selected=' + (row.selected || 'none') + (availability ? ' ' + availability : ''))
  }
  return lines.join('\n')
}

export function buildSetRequest(options, configPayload, env = process.env) {
  const base = String(env.DSH_SUBS_URL || 'http://127.0.0.1:3080/dsh-subscriptions').replace(/\/$/, '')
  const headers = { Accept: 'application/json', 'Content-Type': 'application/json' }
  if (env.DSH_AUTH_TOKEN) headers.Authorization = 'Bearer ' + env.DSH_AUTH_TOKEN
  const config = configPayload && configPayload.config && typeof configPayload.config === 'object'
    ? JSON.parse(JSON.stringify(configPayload.config))
    : {}
  setNested(config, options.setKey, parseConfigValue(options.setValue))
  return {
    url: base + '/config',
    init: { method: 'PUT', headers, body: JSON.stringify({ config, revision: configPayload && configPayload.revision }) },
  }
}

export async function run(argv = process.argv.slice(2), env = process.env, fetchImpl = fetch, sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), io = { out: process.stdout }) {
  const options = parseArgs(argv)
  if (options.help) return { help: true }
  if (options.command === 'login') return runLogin(options, env, fetchImpl, sleepImpl, io)
  if (options.command === 'tui') {
    const base = String(env.DSH_SUBS_URL || 'http://127.0.0.1:3080/dsh-subscriptions').replace(/\/$/, '')
    const headers = { Accept: 'application/json' }
    if (env.DSH_AUTH_TOKEN) headers.Authorization = 'Bearer ' + env.DSH_AUTH_TOKEN
    const get = (path) => fetchImpl(base + path, { method: 'GET', headers }).then(async (res) => {
      const text = await res.text()
      if (!res.ok) throw new Error('HTTP ' + res.status + ': ' + text.slice(0, 300))
      return JSON.parse(text || '{}')
    })
    const [health, sources, snapshots, config] = await Promise.all([
      get('/health'), get('/sources'), get('/vault/snapshots'), get('/config'),
    ])
    const data = { health, sources, snapshots, accounts: (config && config.accounts) || [] }
    return { text: renderTui(data, { color: false }), tuiData: data, contentType: 'text/plain' }
  }
  if (options.command === 'doctor') {
    const diagReq = buildRequest({ command: 'diagnostics' }, env)
    const srcReq = buildRequest({ command: 'sources' }, env)
    const [diagRes, srcRes] = await Promise.all([fetchImpl(diagReq.url, diagReq.init), fetchImpl(srcReq.url, srcReq.init)])
    const diagText = await diagRes.text()
    const srcText = await srcRes.text()
    if (!diagRes.ok) throw new Error('HTTP ' + diagRes.status + ': ' + diagText.slice(0, 500))
    if (!srcRes.ok) throw new Error('HTTP ' + srcRes.status + ': ' + srcText.slice(0, 500))
    const payload = { diagnostics: JSON.parse(diagText || '{}'), sources: JSON.parse(srcText || '{}') }
    return {
      text: options.json ? JSON.stringify(payload, null, 2) + '\n' : formatDoctor(payload),
      contentType: options.json ? 'application/json' : 'text/plain',
      code: doctorFailed(payload) ? 1 : 0,
    }
  }
  if (options.command === 'packs' && options.packAction === 'add') {
    if (!options.packFile) throw new Error('packs add requires a JSON file')
    const pack = JSON.parse(await readFile(options.packFile, 'utf8'))
    const validate = buildValidatePackRequest(pack.pack || pack, env)
    const checked = await fetchImpl(validate.url, validate.init)
    const checkedText = await checked.text()
    if (!checked.ok) throw new Error('invalid pack: ' + checkedText.slice(0, 500))
    const current = await fetchImpl(buildRequest({ command: 'config' }, env).url, buildRequest({ command: 'config' }, env).init)
    const currentText = await current.text()
    if (!current.ok) throw new Error('HTTP ' + current.status + ': ' + currentText.slice(0, 500))
    const payload = JSON.parse(currentText || '{}')
    const nextConfig = Object.assign({}, payload.config, {
      providerPacks: mergeProviderPack(payload.config && payload.config.providerPacks, pack.pack || pack),
    })
    const put = buildSetRequest({ setKey: 'providerPacks', setValue: JSON.stringify(nextConfig.providerPacks) }, { config: nextConfig, revision: payload.revision }, env)
    const saved = await fetchImpl(put.url, put.init)
    const savedText = await saved.text()
    if (!saved.ok) throw new Error('HTTP ' + saved.status + ': ' + savedText.slice(0, 500))
    return { text: 'saved provider pack ' + ((pack.pack && pack.pack.id) || pack.id || ''), contentType: 'text/plain' }
  }
  let request = buildRequest(options.command === 'set' ? { ...options, command: 'config' } : options, env)
  if (options.command === 'set') {
    const current = await fetchImpl(request.url, request.init)
    const text = await current.text()
    if (!current.ok) throw new Error('HTTP ' + current.status + ': ' + text.slice(0, 500))
    request = buildSetRequest(options, JSON.parse(text || '{}'), env)
  }
  const res = await fetchImpl(request.url, request.init)
  const text = await res.text()
  if (!res.ok) throw new Error('HTTP ' + res.status + ': ' + text.slice(0, 500))
  if (options.command === 'vault' && !options.json) {
    try {
      const payload = JSON.parse(text || '{}')
      if (options.vaultAction === 'status') return { text: formatSnapshotStatus(payload), contentType: 'text/plain' }
      if (options.vaultAction === 'snapshots' || !options.vaultAction) return { text: formatSnapshots(payload), contentType: 'text/plain' }
      if (options.vaultAction === 'snapshot') return { text: 'created ' + (payload.snapshot && payload.snapshot.id), contentType: 'text/plain' }
      if (options.vaultAction === 'restore') return { text: 'restored ' + (payload.slotCount || 0) + ' slots', contentType: 'text/plain' }
    } catch { /* fall back to raw */ }
  }
  if (options.command === 'packs' && options.packAction === 'catalog') {
    try {
      const payload = JSON.parse(text || '{}')
      if (options.json) return { text: JSON.stringify(payload.catalog || [], null, 2), contentType: 'application/json' }
      return {
        text: (payload.catalog || []).map((entry) => entry.id + '  ' + entry.displayName + '  ' + entry.baseUrl).join('\n'),
        contentType: 'text/plain',
      }
    } catch { /* fall back to raw */ }
  }
  if (options.command === 'packs' && options.packAction !== 'add') {
    try {
      const payload = JSON.parse(text || '{}')
      return { text: formatPacks((payload.config && payload.config.providerPacks) || []), contentType: 'application/json' }
    } catch { /* fall back to raw */ }
  }
  if (options.command === 'sources' && !options.json) {
    try { return { text: formatSources(JSON.parse(text || '{}')), contentType: 'text/plain' } } catch { /* fall back to raw */ }
  }
  if (options.command === 'simulate') {
    try {
      const payload = JSON.parse(text || '{}')
      if (options.json) return { text: JSON.stringify(payload, null, 2), contentType: 'application/json' }
      return { text: formatSimulation(payload), contentType: 'text/plain' }
    } catch { /* fall back to raw */ }
  }
  if (options.command === 'report' && !options.json) {
    try {
      const payload = JSON.parse(text || '{}')
      return { text: formatWeeklyReport(payload.weekly), contentType: 'text/plain' }
    } catch { /* fall back to raw */ }
  }
  return { text, contentType: res.headers.get('content-type') || '' }
}

async function runTui(initial) {
  let cleanup = () => {}
  const paint = (data) => process.stdout.write('\x1b[2J\x1b[H' + renderTui(data, { color: true }) + '\n')
  paint(initial)
  const onKey = async (buf) => {
    const key = String(buf)
    if (key === 'q' || key === '\u0003') { cleanup(); process.exit(0) }
    if (key === 'r') {
      try {
        const next = await run(['tui', '--once'])
        if (next.tuiData) paint(next.tuiData)
      } catch (err) { process.stdout.write('\n' + String(err && err.message || err) + '\n') }
    }
  }
  if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {
    process.stdin.setRawMode(true)
    process.stdin.resume()
    process.stdin.on('data', onKey)
    cleanup = () => {
      process.stdin.removeListener('data', onKey)
      process.stdin.setRawMode(false)
      process.stdin.pause()
    }
  }
}

async function main() {
  const argv = process.argv.slice(2)
  const options = parseArgs(argv)
  const result = await run(argv)
  if (result.help) {
    process.stdout.write('Usage: dsh-subscriptions <status|login|report|usage|fast|config|set|sources|simulate|packs|vault|tui|doctor> [options]\n  login <provider> [--index N] [--device|--browser] [--no-wait] [--timeout sec] [--json]\n  report [--json]\n  usage --csv --type accounts|calls\n  fast <session> [fast|standard]\n  config\n  set <dot.path> <value>\n  sources [--json]\n  simulate --model <id> [--provider <id>] [--preset <name>] [--context-tokens N] [--has-tools] [--has-images] [--at-time <iso>] [--override <ref=status>] [--json]\n  packs\n  packs catalog [--json]\n  packs add <file.json>\n  vault snapshots | vault snapshot [label] | vault restore <id> | vault status\n  tui [--once]\n  doctor [--json]\n')
    return
  }
  if (result.tuiData && !options.once) { await runTui(result.tuiData); return }
  process.stdout.write(result.text.endsWith('\n') ? result.text : result.text + '\n')
  if (result.code) process.exitCode = result.code
}

/** Resolve symlinks so the npm/pnpm bin shim still starts main(). */
export function isEntrypoint(entry, modulePath = fileURLToPath(import.meta.url)) {
  if (!entry) return false
  if (entry === modulePath) return true
  try {
    return realpathSync(entry) === realpathSync(modulePath)
  } catch {
    return false
  }
}

if (isEntrypoint(process.argv[1])) {
  main().catch((err) => {
    process.stderr.write(String(err && err.message || err) + '\n')
    process.exitCode = 1
  })
}
