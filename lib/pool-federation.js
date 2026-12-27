import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { ignoreError } from './catch-log.js'
import { resolveDeviceIdentity } from './device-identity.js'
import { validateOutboundUrl, resolvePublicAddress } from './webhook-url.js'

/**
 * #1261: peer state federation. Nodes exchange compact runtime events
 * (lease/cooldown/quarantine/quota deltas) with HMAC-SHA256 authentication.
 * Events carry only hashed account ids and state metadata: never tokens,
 * prompts or credential values. Local operation never depends on peer uptime.
 */

export const FEDERATION_DEFAULTS = Object.freeze({
  enabled: false,
  transport: 'http',
  sharedSecretEnv: 'DSH_SUBS_FEDERATION_SECRET',
  peers: [],
  syncIntervalMs: 10000,
  leaseTtlMs: 60000,
  filePath: '',
  maxEvents: 500,
  replayWindowMs: 60000,
})

const EVENT_TYPES = new Set([
  'lease.acquire', 'lease.release',
  'cooldown.set', 'cooldown.clear',
  'quarantine.set', 'quarantine.clear',
  'quota.delta',
])

export function accountIdForRef(ref) {
  return createHash('sha256').update(String(ref || '')).digest('hex').slice(0, 16)
}

export function accountIdForLeaseKey(key) {
  const text = String(key || '')
  const hash = text.indexOf('#')
  return accountIdForRef(hash >= 0 ? text.slice(hash + 1) : text)
}

function numberOr(value, fallback, min = 0) {
  const n = Number(value)
  return Number.isFinite(n) && n >= min ? n : fallback
}

export function normalizeFederationConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const peers = (Array.isArray(src.peers) ? src.peers : [])
    .map((peer) => {
      if (typeof peer === 'string') return { id: peer, url: peer }
      if (!peer || typeof peer !== 'object') return null
      return { id: String(peer.id || peer.url || '').trim(), url: String(peer.url || '').trim() }
    })
    .filter((peer) => peer && peer.id && peer.url)
  return {
    enabled: src.enabled === true,
    transport: String(src.transport || 'http').toLowerCase() === 'file' ? 'file' : 'http',
    sharedSecretEnv: String(src.sharedSecretEnv || FEDERATION_DEFAULTS.sharedSecretEnv).trim(),
    peers,
    syncIntervalMs: Math.floor(numberOr(src.syncIntervalMs, FEDERATION_DEFAULTS.syncIntervalMs, 1000)),
    leaseTtlMs: Math.floor(numberOr(src.leaseTtlMs, FEDERATION_DEFAULTS.leaseTtlMs, 1000)),
    filePath: String(src.filePath || '').trim(),
    maxEvents: Math.floor(numberOr(src.maxEvents, FEDERATION_DEFAULTS.maxEvents, 10)),
    replayWindowMs: Math.floor(numberOr(src.replayWindowMs, FEDERATION_DEFAULTS.replayWindowMs, 1000)),
  }
}

export function federationSecretFor(config = {}, env = process.env) {
  const name = String(config.sharedSecretEnv || FEDERATION_DEFAULTS.sharedSecretEnv)
  return String((env && env[name]) || '').trim()
}

export function federationSignature(secret, { nodeId = '', timestamp = '', nonce = '', body = '' } = {}) {
  return createHmac('sha256', String(secret || ''))
    .update(String(nodeId) + '.' + String(timestamp) + '.' + String(nonce) + '.' + String(body))
    .digest('hex')
}

function headersOf(input) {
  const headers = input && input.headers ? input.headers : {}
  const out = {}
  for (const [key, value] of Object.entries(headers)) {
    if (value != null) out[String(key).toLowerCase()] = String(Array.isArray(value) ? value[0] : value)
  }
  return out
}

/** @param {any} [input] */
export function verifyFederationRequest(input = {}) {
  const { secret, headers, body, now = Date.now(), windowMs = 60000 } = input
  if (!secret) return { ok: false, error: 'federation secret is not configured' }
  const h = headersOf({ headers })
  const nodeId = h['x-dsh-federation-node'] || ''
  const timestamp = h['x-dsh-federation-timestamp'] || ''
  const nonce = h['x-dsh-federation-nonce'] || ''
  const signature = h['x-dsh-federation-signature'] || ''
  if (!nodeId || !timestamp || !nonce || !signature) return { ok: false, error: 'missing federation signature headers' }
  const ts = Number(timestamp)
  if (!Number.isFinite(ts) || Math.abs(Number(now) - ts) > windowMs) return { ok: false, error: 'stale federation timestamp' }
  const expected = federationSignature(secret, { nodeId, timestamp, nonce, body })
  const a = Buffer.from(signature, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, error: 'invalid federation signature' }
  return { ok: true, nodeId, timestamp: ts, nonce }
}

function hashState(map, now) {
  const out = []
  for (const [accountId, row] of map.entries()) {
    if (!row || (row.until && row.until <= now)) continue
    out.push({ accountId, until: row.until || 0, reason: row.reason || null, nodeId: row.nodeId || null })
  }
  return out.sort((x, y) => x.accountId.localeCompare(y.accountId))
}

export class PoolFederation {
  constructor(options = {}) {
    const identity = resolveDeviceIdentity({ id: options.nodeId || '', label: options.label || '' })
    this.nodeId = identity.id
    this.secret = String(options.secret || '').trim()
    this.config = normalizeFederationConfig(options.config || options)
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.fetchImpl = options.fetchImpl || fetch
    this.lookupImpl = options.lookupImpl
    this.resolveAccountRef = typeof options.resolveAccountRef === 'function' ? options.resolveAccountRef : null
    this.onRemoteEvent = typeof options.onRemoteEvent === 'function' ? options.onRemoteEvent : null
    this.applyingRemote = false
    this.counter = 0
    this.events = []
    this.outbox = []
    this.seen = new Map()
    this.nonces = new Map()
    this.peerAcks = new Map()
    this.peerStatus = new Map()
    this.fileWritten = new Set()
    this.leases = new Map()
    this.cooldowns = new Map()
    this.quarantines = new Map()
    this.quota = new Map()
    this.stats = { published: 0, sent: 0, received: 0, rejected: 0, syncErrors: 0 }
  }

  get enabled() {
    return this.config.enabled === true
  }

  configure(config = {}, secret = undefined) {
    this.config = normalizeFederationConfig(config)
    if (secret !== undefined) this.secret = String(secret || '').trim()
    return this.config
  }

  _pruneSeen(now) {
    const cutoff = now - Math.max(this.config.replayWindowMs * 10, 10 * 60 * 1000)
    for (const [id, at] of this.seen.entries()) {
      if (at < cutoff) this.seen.delete(id)
    }
    while (this.seen.size > 5000) this.seen.delete(this.seen.keys().next().value)
    for (const [nonce, at] of this.nonces.entries()) {
      if (at < now - this.config.replayWindowMs * 2) this.nonces.delete(nonce)
    }
    while (this.nonces.size > 5000) this.nonces.delete(this.nonces.keys().next().value)
  }

  _newEvent(type, payload = {}) {
    if (!EVENT_TYPES.has(type)) throw new Error('unknown federation event: ' + type)
    const event = {
      id: this.nodeId + '-' + this.now().toString(36) + '-' + (this.counter += 1).toString(36) + '-' + randomBytes(4).toString('hex'),
      nodeId: this.nodeId,
      at: this.now(),
      type,
      ...payload,
    }
    return event
  }

  recordLocal(type, payload = {}) {
    if (!this.enabled) return null
    const event = this._newEvent(type, payload)
    this.events.push(event)
    this.outbox.push(event)
    if (this.events.length > this.config.maxEvents) this.events.splice(0, this.events.length - this.config.maxEvents)
    if (this.outbox.length > this.config.maxEvents) this.outbox.splice(0, this.outbox.length - this.config.maxEvents)
    this.seen.set(event.id, event.at)
    this.stats.published += 1
    return event
  }

  _pruneLeases(now) {
    for (const [accountId, holders] of this.leases.entries()) {
      for (const [nodeId, row] of holders.entries()) {
        if (!row || Number(row.expiresAt) <= now) holders.delete(nodeId)
      }
      if (holders.size === 0) this.leases.delete(accountId)
    }
  }

  applyEvent(event, { remote = true, now = this.now() } = {}) {
    if (!event || typeof event !== 'object' || !EVENT_TYPES.has(event.type) || !event.id || !event.nodeId) return false
    this._pruneSeen(now)
    if (this.seen.has(event.id)) return false
    this.seen.set(event.id, now)
    const at = Number(event.at) || now
    const accountId = String(event.accountId || '')
    if (!accountId && event.type !== 'lease.release') return false
    if (event.type === 'lease.acquire') {
      const ttl = Math.max(1000, Number(event.ttlMs) || this.config.leaseTtlMs)
      const expiresAt = Number(event.expiresAt) || at + ttl
      if (!this.leases.has(accountId)) this.leases.set(accountId, new Map())
      this.leases.get(accountId).set(String(event.nodeId), { nodeId: String(event.nodeId), expiresAt, ttlMs: ttl, updatedAt: at })
    } else if (event.type === 'lease.release') {
      const holders = this.leases.get(accountId)
      if (holders) {
        holders.delete(String(event.nodeId))
        if (holders.size === 0) this.leases.delete(accountId)
      }
    } else if (event.type === 'cooldown.set' || event.type === 'quarantine.set') {
      const map = event.type === 'cooldown.set' ? this.cooldowns : this.quarantines
      const until = Number(event.until) || 0
      const prev = map.get(accountId)
      if (!prev || until >= Number(prev.until || 0)) {
        map.set(accountId, { until, reason: event.reason || null, nodeId: String(event.nodeId), at })
      }
    } else if (event.type === 'cooldown.clear' || event.type === 'quarantine.clear') {
      const map = event.type === 'cooldown.clear' ? this.cooldowns : this.quarantines
      const prev = map.get(accountId)
      if (prev && Number(prev.until || 0) <= at) map.delete(accountId)
    } else if (event.type === 'quota.delta') {
      const windowId = String(event.windowId || 'default')
      const key = accountId + ':' + windowId
      const prev = this.quota.get(key) || { accountId, windowId, tokensDelta: 0, requestsDelta: 0, eventIds: new Set() }
      if (!prev.eventIds.has(event.id)) {
        prev.eventIds.add(event.id)
        prev.tokensDelta += Number(event.tokensDelta) || 0
        prev.requestsDelta += Number(event.requestsDelta) || 0
      }
      while (prev.eventIds.size > 2000) prev.eventIds.delete(prev.eventIds.values().next().value)
      this.quota.set(key, prev)
    }
    this.events.push(event)
    if (this.events.length > this.config.maxEvents) this.events.splice(0, this.events.length - this.config.maxEvents)
    if (remote && event.nodeId !== this.nodeId) {
      this.stats.received += 1
      if (this.onRemoteEvent) {
        this.applyingRemote = true
        try { this.onRemoteEvent({ ...event, ref: this.resolveAccountRef ? this.resolveAccountRef(accountId) : null }) }
        catch (err) { ignoreError('pool-federation.js: remote event handler failed', err) }
        finally { this.applyingRemote = false }
      }
    }
    return true
  }

  activeLeases(accountId, now = this.now()) {
    this._pruneLeases(now)
    const holders = this.leases.get(accountId)
    return holders ? [...holders.values()].sort((a, b) => a.expiresAt - b.expiresAt) : []
  }

  remoteLease(accountId, now = this.now()) {
    const own = String(this.nodeId)
    const rows = this.activeLeases(accountId, now).filter((row) => row.nodeId !== own)
    return rows.length ? { ...rows[0], holder: { host: rows[0].nodeId, pid: 0, remote: true, expiresAt: rows[0].expiresAt } } : null
  }

  quotaTotals(accountId, windowId = null) {
    const out = []
    for (const row of this.quota.values()) {
      if (accountId && row.accountId !== accountId) continue
      if (windowId && row.windowId !== windowId) continue
      out.push({ accountId: row.accountId, windowId: row.windowId, tokensDelta: row.tokensDelta, requestsDelta: row.requestsDelta })
    }
    return out
  }

  outgoingFor(peerId) {
    const acked = this.peerAcks.get(peerId) || new Set()
    return this.outbox.filter((event) => !acked.has(event.id))
  }

  _markSent(peerId, events) {
    let acked = this.peerAcks.get(peerId)
    if (!acked) { acked = new Set(); this.peerAcks.set(peerId, acked) }
    for (const event of events) acked.add(event.id)
    while (acked.size > this.config.maxEvents) acked.delete(acked.values().next().value)
  }

  async _validatePeer(peer) {
    const checked = validateOutboundUrl(peer.url)
    if (!checked.ok) return { ok: false, reason: checked.reason }
    const hostname = new URL(checked.url).hostname
    const resolved = await resolvePublicAddress(hostname, this.lookupImpl ? { lookupImpl: this.lookupImpl } : {})
    if (!resolved.ok) return { ok: false, reason: resolved.reason }
    return { ok: true, url: checked.url, address: resolved.address, family: resolved.family }
  }

  async pushToPeers({ now = this.now(), fetchImpl = this.fetchImpl } = {}) {
    if (!this.enabled || this.config.transport !== 'http') return { pushed: 0, peers: [] }
    const results = []
    for (const peer of this.config.peers) {
      const events = this.outgoingFor(peer.id)
      if (!events.length) {
        results.push({ id: peer.id, ok: true, sent: 0 })
        continue
      }
      const checked = await this._validatePeer(peer)
      if (!checked.ok) {
        this.stats.syncErrors += 1
        this.peerStatus.set(peer.id, { id: peer.id, ok: false, error: checked.reason, at: now })
        results.push({ id: peer.id, ok: false, error: checked.reason, sent: 0 })
        continue
      }
      const body = JSON.stringify({ nodeId: this.nodeId, events })
      const timestamp = String(now)
      const nonce = randomBytes(12).toString('hex')
      const headers = {
        'content-type': 'application/json',
        accept: 'application/json',
        'x-dsh-federation-node': this.nodeId,
        'x-dsh-federation-timestamp': timestamp,
        'x-dsh-federation-nonce': nonce,
        'x-dsh-federation-signature': federationSignature(this.secret, { nodeId: this.nodeId, timestamp, nonce, body }),
      }
      try {
        const res = await fetchImpl(checked.url, { method: 'POST', headers, body, signal: AbortSignal.timeout(10000) })
        if (!res.ok) throw new Error('peer HTTP ' + res.status)
        this._markSent(peer.id, events)
        this.stats.sent += events.length
        this.peerStatus.set(peer.id, { id: peer.id, ok: true, sent: events.length, at: now })
        results.push({ id: peer.id, ok: true, sent: events.length })
      } catch (err) {
        this.stats.syncErrors += 1
        this.peerStatus.set(peer.id, { id: peer.id, ok: false, error: String(err && err.message || err).slice(0, 200), at: now })
        results.push({ id: peer.id, ok: false, error: String(err && err.message || err).slice(0, 200), sent: 0 })
      }
    }
    return { pushed: results.filter((row) => row.ok).reduce((sum, row) => sum + row.sent, 0), peers: results }
  }

  /** @param {any} [input] */
  receive(input = {}) {
    const { headers, body, now = this.now() } = input
    const raw = typeof body === 'string' ? body : Buffer.isBuffer(body) ? body.toString('utf8') : String(body || '')
    const verified = verifyFederationRequest({
      secret: this.secret,
      headers,
      body: raw,
      now,
      windowMs: this.config.replayWindowMs,
    })
    if (!verified.ok) {
      this.stats.rejected += 1
      return { ok: false, status: verified.error === 'federation secret is not configured' ? 403 : 401, error: verified.error }
    }
    this._pruneSeen(now)
    if (this.nonces.has(verified.nonce)) {
      this.stats.rejected += 1
      return { ok: false, status: 401, error: 'replayed federation nonce' }
    }
    this.nonces.set(verified.nonce, now)
    let payload
    try { payload = JSON.parse(raw || '{}') } catch { return { ok: false, status: 400, error: 'invalid json' } }
    const events = Array.isArray(payload && payload.events) ? payload.events : []
    if (events.length > this.config.maxEvents) {
      this.stats.rejected += 1
      return { ok: false, status: 413, error: 'too many events' }
    }
    let accepted = 0
    for (const event of events) {
      if (!event || typeof event !== 'object') continue
      if (!this.applyEvent({ ...event, nodeId: event.nodeId || verified.nodeId }, { remote: true, now })) continue
      accepted += 1
    }
    return { ok: true, status: 200, accepted, nodeId: this.nodeId }
  }

  syncFile({ now = this.now() } = {}) {
    if (!this.enabled || this.config.transport !== 'file') return { ok: false, reason: 'file transport is not active' }
    const raw = String(this.config.filePath || '').trim()
    if (!raw) return { ok: false, reason: 'federation.filePath is not configured' }
    if (raw.includes('\0') || raw.split(/[\\/]+/).includes('..') || !path.isAbsolute(raw)) {
      return { ok: false, reason: 'federation.filePath must be an absolute path without traversal segments' }
    }
    const file = path.normalize(raw)
    try {
      let incoming = []
      if (fs.existsSync(file)) {
        const text = fs.readFileSync(file, 'utf8')
        for (const line of text.split('\n')) {
          if (!line.trim()) continue
          try { incoming.push(JSON.parse(line)) } catch (err) { ignoreError('pool-federation.js: skip malformed line', err) }
        }
      }
      let accepted = 0
      for (const event of incoming) {
        if (this.applyEvent(event, { remote: true, now })) accepted += 1
      }
      const unsent = this.outbox.filter((event) => !this.fileWritten.has(event.id))
      if (unsent.length) {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.appendFileSync(file, unsent.map((event) => JSON.stringify(event)).join('\n') + '\n', { encoding: 'utf8', mode: 0o600 })
        for (const event of unsent) this.fileWritten.add(event.id)
        this.stats.sent += unsent.length
      }
      while (this.fileWritten.size > this.config.maxEvents) this.fileWritten.delete(this.fileWritten.values().next().value)
      return { ok: true, accepted, sent: unsent.length, at: now }
    } catch (err) {
      this.stats.syncErrors += 1
      ignoreError('pool-federation.js: file sync failed', err)
      return { ok: false, error: String(err && err.message || err).slice(0, 200) }
    }
  }

  async sync({ now = this.now(), fetchImpl = this.fetchImpl } = {}) {
    if (!this.enabled) return { ok: true, enabled: false }
    if (this.config.transport === 'file') return this.syncFile({ now })
    return this.pushToPeers({ now, fetchImpl })
  }

  snapshot({ now = this.now() } = {}) {
    this._pruneLeases(now)
    const leases = []
    for (const [accountId, holders] of this.leases.entries()) {
      for (const row of holders.values()) leases.push({ accountId, nodeId: row.nodeId, expiresAt: row.expiresAt, ttlMs: row.ttlMs })
    }
    return {
      enabled: this.enabled,
      nodeId: this.nodeId,
      transport: this.config.transport,
      configuredSecret: Boolean(this.secret),
      peers: this.config.peers.map((peer) => ({
        id: peer.id,
        ...(this.peerStatus.get(peer.id) || { ok: null, at: 0 }),
      })),
      leases: leases.sort((a, b) => a.accountId.localeCompare(b.accountId)),
      cooldowns: hashState(this.cooldowns, now),
      quarantines: hashState(this.quarantines, now),
      quota: this.quotaTotals(null, null),
      outbox: this.outbox.length,
      stats: { ...this.stats },
    }
  }
}

let activeFederation = null

export function setActiveFederation(instance) {
  activeFederation = instance || null
  return activeFederation
}

/** Publish a local runtime event without ever echoing remotely-applied ones. */
export function publishFederationEvent(type, payload = {}) {
  const active = activeFederation
  if (!active || !active.enabled || active.applyingRemote) return null
  return active.recordLocal(type, payload)
}

export function federationRemoteLeaseForKey(key, now = Date.now()) {
  const active = activeFederation
  if (!active || !active.enabled) return null
  return active.remoteLease(accountIdForLeaseKey(key), now)
}
