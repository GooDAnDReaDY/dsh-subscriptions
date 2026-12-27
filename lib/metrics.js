// #744: Prometheus text exposition. No secrets, labels escaped, deterministic order.
function label(value) {
  return String(value == null ? '' : value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
}

function add(lines, name, help, type, samples) {
  lines.push('# HELP ' + name + ' ' + help)
  lines.push('# TYPE ' + name + ' ' + type)
  for (const sample of samples) lines.push(name + (sample.labels ? '{' + sample.labels + '}' : '') + ' ' + sample.value)
}

function normalizeModelLabel(model) {
  return String(model || 'unknown').toLowerCase().trim().slice(0, 64) || 'unknown'
}

function ttftMetrics(rows) {
  const buckets = [0.25, 0.5, 1, 2, 5, 10, 30]
  const groups = new Map()
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.ttftMs == null || !Number.isFinite(Number(row.ttftMs))) continue
    const vendor = String(row.provider || 'unknown').toLowerCase()
    const model = normalizeModelLabel(row.model)
    const key = vendor + '|' + model
    const group = groups.get(key) || { vendor, model, values: [] }
    group.values.push(Math.max(0, Number(row.ttftMs) / 1000))
    groups.set(key, group)
  }
  const lines = []
  if (!groups.size) return lines
  lines.push('# HELP dsh_subs_ttft_seconds Time to first token in seconds.', '# TYPE dsh_subs_ttft_seconds histogram')
  for (const key of [...groups.keys()].sort()) {
    const group = groups.get(key)
    const base = 'vendor="' + label(group.vendor) + '",model="' + label(group.model) + '"'
    let cumulative = 0
    for (const bound of buckets) {
      cumulative = group.values.filter((value) => value <= bound).length
      lines.push('dsh_subs_ttft_seconds_bucket{' + base + ',le="' + bound + '"} ' + cumulative)
    }
    lines.push('dsh_subs_ttft_seconds_bucket{' + base + ',le="+Inf"} ' + group.values.length)
    const sum = group.values.reduce((acc, value) => acc + value, 0)
    lines.push('dsh_subs_ttft_seconds_sum{' + base + '} ' + Math.round(sum * 1000000) / 1000000)
    lines.push('dsh_subs_ttft_seconds_count{' + base + '} ' + group.values.length)
  }
  return lines
}

export function formatMetrics({ accounts = [], rows = [], alerts = [], sources = null, providerIncidents = [], pins = null, quality = [], fallbackCompaction = null, escalations = null, hedging = null, responseCache = null, prefixAffinity = null, loopHealth = null, leases = [], includeAccountLabels = false } = {}) {
  const lines = []
  const accountRows = Array.isArray(accounts) ? accounts : []
  add(lines, 'dsh_subscriptions_connected_accounts', 'Accounts with a configured credential.', 'gauge', [
    { value: accountRows.filter((a) => a && a.configured).length },
  ])
  const configured = []
  const usage = []
  const cooldown = []
  for (const account of accountRows) {
    if (!account || !account.provider) continue
    const labels = 'provider="' + label(account.provider) + '",index="' + label(account.index || 1) + '"'
    configured.push({ labels, value: account.configured ? 1 : 0 })
    if (account.usagePercent != null) usage.push({ labels, value: Number(account.usagePercent) })
    const until = Number(account.cooldownUntil) || 0
    cooldown.push({ labels, value: until > Date.now() ? Math.round((until - Date.now()) / 1000) : 0 })
  }
  add(lines, 'dsh_subscriptions_account_configured', '1 when the slot has a credential.', 'gauge', configured)
  add(lines, 'dsh_subscriptions_account_usage_percent', 'Last observed quota usage.', 'gauge', usage)
  add(lines, 'dsh_subscriptions_account_cooldown_seconds', 'Remaining cooldown.', 'gauge', cooldown)

  const incidents = Array.isArray(providerIncidents) ? providerIncidents.filter(Boolean) : []
  add(lines, 'dsh_subscriptions_provider_breaker_open', '1 when the provider-wide breaker is open or half-open.', 'gauge',
    incidents.map((incident) => ({
      labels: 'provider="' + label(incident.provider) + '",state="' + label(incident.state) + '"',
      value: incident.state === 'open' ? 1 : 0.5,
    })))
  add(lines, 'dsh_subscriptions_provider_incidents', 'Provider-wide incidents currently tracked.', 'gauge', [
    { value: incidents.length },
  ])

  if (pins && typeof pins === 'object') {
    add(lines, 'dsh_subscriptions_session_pins_active', 'Active sticky session pins.', 'gauge', [
      { value: Number(pins.activePins) || 0 },
    ])
    add(lines, 'dsh_subscriptions_session_pins_cache_aware', 'Active cache-aware session pins.', 'gauge', [
      { value: Number(pins.cacheAwareActivePins) || 0 },
    ])
    add(lines, 'dsh_subscriptions_session_cache_hit_ratio', 'Cache hit ratio across active pins.', 'gauge', [
      { value: Number(pins.cacheHitRate) || 0 },
    ])
    add(lines, 'dsh_subscriptions_session_cache_tokens_saved', 'Prompt-cache read tokens retained by sticky pins.', 'counter', [
      { value: Number(pins.cacheTokensSaved) || 0 },
    ])
  }

  // #1268: numeric-only quality aggregates keyed by vendor/model/account.
  const qualityRows = Array.isArray(quality) ? quality.filter(Boolean) : []
  const qualityLabels = (row) => 'vendor="' + label(row.vendor) + '",model="' + label(row.model)
    + '",account="' + label(row.accountRef) + '"'
  add(lines, 'dsh_subscriptions_quality_score', 'Passive model quality score (0..1).', 'gauge',
    qualityRows.map((row) => ({ labels: qualityLabels(row), value: Number(row.score) || 0 })))
  add(lines, 'dsh_subscriptions_quality_degraded', '1 when the model quality is degraded or poor.', 'gauge',
    qualityRows.map((row) => ({
      labels: qualityLabels(row) + ',status="' + label(row.status) + '"',
      value: row.status === 'healthy' ? 0 : 1,
    })))
  add(lines, 'dsh_subscriptions_quality_samples', 'Responses in the quality window.', 'gauge',
    qualityRows.map((row) => ({ labels: qualityLabels(row), value: Number(row.samples) || 0 })))

  if (fallbackCompaction && typeof fallbackCompaction === 'object') {
    add(lines, 'dsh_subscriptions_fallback_compactions_total', 'Cascade fallbacks whose context was compacted.', 'counter', [
      { value: Number(fallbackCompaction.compactedRequests) || 0 },
    ])
    add(lines, 'dsh_subscriptions_fallback_compaction_saved_tokens', 'Estimated input tokens removed by fallback compaction.', 'counter', [
      { value: Number(fallbackCompaction.savedTokens) || 0 },
    ])
    add(lines, 'dsh_subscriptions_fallback_compaction_dropped_turns', 'Historical turns dropped by fallback compaction.', 'counter', [
      { value: Number(fallbackCompaction.droppedTurns) || 0 },
    ])
    add(lines, 'dsh_subscriptions_fallback_compaction_unfit', 'Fallback candidates skipped because the compacted context still did not fit.', 'counter', [
      { value: Number(fallbackCompaction.unfits) || 0 },
    ])
  }

  // #1269: escalation activity and the reason a turn stayed on the fast model.
  if (escalations && typeof escalations === 'object') {
    add(lines, 'dsh_subscriptions_escalations_triggered_total', 'Smart escalations started.', 'counter', [
      { value: Number(escalations.escalationsTriggered) || 0 },
    ])
    const reasons = escalations.escalationReasons && typeof escalations.escalationReasons === 'object'
      ? escalations.escalationReasons
      : {}
    add(lines, 'dsh_subscriptions_escalation_reasons_total', 'Escalations by trigger reason.', 'counter',
      Object.entries(reasons).sort().map(([reason, value]) => ({
        labels: 'reason="' + label(reason) + '"',
        value: Number(value) || 0,
      })))
    const blocked = escalations.escalationBlocked && typeof escalations.escalationBlocked === 'object'
      ? escalations.escalationBlocked
      : {}
    add(lines, 'dsh_subscriptions_escalation_blocked_total', 'Escalations refused by a guard.', 'counter',
      Object.entries(blocked).sort().map(([reason, value]) => ({
        labels: 'reason="' + label(reason) + '"',
        value: Number(value) || 0,
      })))
    add(lines, 'dsh_subscriptions_escalation_base_model_turns_total', 'Turns served by the economy model; flagship requests avoided.', 'counter', [
      { value: Number(escalations.baseTurns) || 0 },
    ])
    add(lines, 'dsh_subscriptions_escalation_flagship_turns_total', 'Turns served by the escalated model.', 'counter', [
      { value: Number(escalations.flagshipTurns) || 0 },
    ])
    add(lines, 'dsh_subscriptions_escalation_sessions_active', 'Sessions with escalation state.', 'gauge', [
      { value: Number(escalations.activeSessions) || 0 },
    ])
  }

  // #1263: speculative-race activity and the guard that suppressed it.
  if (hedging && typeof hedging === 'object') {
    add(lines, 'dsh_subscriptions_hedges_triggered_total', 'Hedged requests that started a secondary attempt.', 'counter', [
      { value: Number(hedging.hedgesTriggered) || 0 },
    ])
    add(lines, 'dsh_subscriptions_hedges_won_by_secondary_total', 'Hedged races won by the secondary account.', 'counter', [
      { value: Number(hedging.hedgesWonBySecondary) || 0 },
    ])
    add(lines, 'dsh_subscriptions_hedge_saved_ttft_ms_total', 'Estimated TTFT saved by winning hedges.', 'counter', [
      { value: Number(hedging.savedTtftMs) || 0 },
    ])
    const skipped = hedging.skipped && typeof hedging.skipped === 'object' ? hedging.skipped : {}
    add(lines, 'dsh_subscriptions_hedges_skipped_total', 'Hedges suppressed by a safety guard.', 'counter',
      Object.entries(skipped).sort().map(([reason, value]) => ({
        labels: 'reason="' + label(reason) + '"',
        value: Number(value) || 0,
      })))
  }

  if (responseCache && typeof responseCache === 'object') {
    add(lines, 'dsh_subscriptions_response_cache_hits_total', 'Deterministic responses served from the local cache.', 'counter', [
      { value: Number(responseCache.hits) || 0 },
    ])
    add(lines, 'dsh_subscriptions_response_cache_misses_total', 'Deterministic responses that missed the local cache.', 'counter', [
      { value: Number(responseCache.misses) || 0 },
    ])
    add(lines, 'dsh_subscriptions_response_cache_saved_tokens_total', 'Tokens saved by local cache hits.', 'counter', [
      { value: Number(responseCache.savedTokens) || 0 },
    ])
    add(lines, 'dsh_subscriptions_response_cache_entries', 'Disk entries currently indexed in the response cache.', 'gauge', [
      { value: Number(responseCache.entries) || 0 },
    ])
  }
  if (prefixAffinity && typeof prefixAffinity === 'object') {
    add(lines, 'dsh_subscriptions_prefix_affinity_entries', 'Active prefix-affinity LRU entries.', 'gauge', [
      { value: Number(prefixAffinity.entries) || 0 },
    ])
    add(lines, 'dsh_subscriptions_prefix_affinity_hits_total', 'Prefix-affinity hits.', 'counter', [
      { value: Number(prefixAffinity.hits) || 0 },
    ])
    add(lines, 'dsh_subscriptions_prefix_affinity_misses_total', 'Prefix-affinity misses or expired entries.', 'counter', [
      { value: Number(prefixAffinity.misses) || 0 },
    ])
  }

  const selected = []
  for (const row of (sources && Array.isArray(sources.providers) ? sources.providers : [])) {
    if (!row || !row.selected) continue
    selected.push({ labels: 'provider="' + label(row.provider) + '",source="' + label(row.selected) + '"', value: 1 })
  }
  add(lines, 'dsh_subscriptions_source_selected', 'Selected source for a provider.', 'gauge', selected)

  const byRequest = new Map()
  for (const row of (Array.isArray(rows) ? rows : [])) {
    const provider = row && row.provider ? row.provider : 'unknown'
    const status = row && row.status != null ? row.status : 'unknown'
    const key = provider + '|' + status
    byRequest.set(key, (byRequest.get(key) || 0) + 1)
  }
  add(lines, 'dsh_subscriptions_requests_total', 'Recorded requests by provider and status.', 'counter',
    [...byRequest.entries()].sort().map(([key, value]) => {
      const [provider, status] = key.split('|')
      return { labels: 'provider="' + label(provider) + '",status="' + label(status) + '"', value }
    }))

  const bySeverity = new Map()
  for (const alert of (Array.isArray(alerts) ? alerts : [])) {
    const severity = alert && alert.severity ? alert.severity : 'warn'
    bySeverity.set(severity, (bySeverity.get(severity) || 0) + 1)
  }
  add(lines, 'dsh_subscriptions_alerts_total', 'Recent alerts by severity.', 'counter',
    [...bySeverity.entries()].sort().map(([severity, value]) => ({ labels: 'severity="' + label(severity) + '"', value })))

  // #1270: extended Prometheus metrics. Names follow the public dsh_subs_* contract.
  lines.push(...ttftMetrics(rows))

  const quotaRows = []
  const accountRowsForQuota = Array.isArray(accounts) ? accounts : []
  const includeAcc = includeAccountLabels === true
  for (const account of accountRowsForQuota) {
    if (!account || !account.provider) continue
    const vendor = String(account.provider).toLowerCase()
    const provider = String(account.provider)
    const windows = Array.isArray(account.windows) && account.windows.length
      ? account.windows
      : (Array.isArray(account.usage) && account.usage.length
        ? account.usage
        : (account.quota && Array.isArray(account.quota.windows) && account.quota.windows.length
          ? account.quota.windows
          : [{ id: 'quota', remainingPercent: account.quota && account.quota.remainingPercent != null ? account.quota.remainingPercent : null, usedPercent: account.usagePercent != null ? Number(account.usagePercent) : (account.quota && account.quota.usedPercent) }]))
    for (const win of windows) {
      if (!win || typeof win !== 'object') continue
      let ratio = null
      if (win.remainingPercent != null && Number.isFinite(Number(win.remainingPercent))) ratio = Number(win.remainingPercent) / 100
      else if (win.remaining != null && win.limit != null && Number(win.limit) > 0) ratio = Number(win.remaining) / Number(win.limit)
      else if (win.usedPercent != null && Number.isFinite(Number(win.usedPercent))) ratio = 1 - Number(win.usedPercent) / 100
      if (ratio == null || !Number.isFinite(ratio)) continue
      ratio = Math.max(0, Math.min(1, Math.round(ratio * 10000) / 10000))
      const windowId = String(win.id || win.en || win.label || 'quota')
      const labels = 'provider="' + label(provider) + '",vendor="' + label(vendor) + '",window="' + label(windowId) + '"'
        + (includeAcc ? ',account="' + label(account.ref || (provider + '#' + (account.index || 1))) + '"' : '')
      quotaRows.push({ labels, value: ratio })
    }
  }
  if (quotaRows.length) add(lines, 'dsh_subs_quota_remaining_ratio', 'Remaining quota ratio per vendor/account window.', 'gauge', quotaRows)

  const breakerStates = new Map()
  const providers = new Set()
  for (const incident of incidents) if (incident && incident.provider) providers.add(String(incident.provider))
  for (const account of accountRowsForQuota) if (account && account.provider) providers.add(String(account.provider))
  if (sources && Array.isArray(sources.providers)) for (const row of sources.providers) if (row && row.provider) providers.add(String(row.provider))
  for (const incident of incidents) {
    if (!incident || !incident.provider) continue
    const state = incident.state === 'open' ? 2 : (incident.state === 'half-open' || incident.state === 'half_open' ? 1 : 0)
    breakerStates.set(String(incident.provider), Math.max(breakerStates.get(String(incident.provider)) || 0, state))
  }
  add(lines, 'dsh_subs_circuit_breaker_state', 'Provider circuit breaker state: 0 closed, 1 half-open, 2 open.', 'gauge',
    [...providers].sort().map((provider) => ({
      labels: 'provider="' + label(provider) + '"',
      value: breakerStates.get(provider) || 0,
    })))

  if (loopHealth && loopHealth.loops && typeof loopHealth.loops === 'object') {
    add(lines, 'dsh_subs_loop_consecutive_failures', 'Consecutive failures of each background loop.', 'gauge',
      Object.entries(loopHealth.loops).sort((a, b) => a[0].localeCompare(b[0])).map(([name, row]) => ({
        labels: 'loop="' + label(name) + '"',
        value: Number(row && row.consecutiveFailures) || 0,
      })))
  }

  const leaseCounts = new Map()
  for (const lease of Array.isArray(leases) ? leases : []) {
    const key = String((lease && (lease.key || lease.accountId || lease.ref)) || '')
    if (!key) continue
    const sep = key.indexOf('#')
    const vendor = (sep >= 0 ? key.slice(0, sep) : String(lease.vendor || 'unknown')).toLowerCase()
    leaseCounts.set(vendor, (leaseCounts.get(vendor) || 0) + 1)
  }
  add(lines, 'dsh_subs_active_leases', 'Active account leases by vendor.', 'gauge',
    [...leaseCounts.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([vendor, value]) => ({
      labels: 'vendor="' + label(vendor) + '"',
      value,
    })))

  return lines.join('\n') + '\n'
}
