import { lookupTokenRate } from './pricing.js'

const DAY_MS = 24 * 60 * 60 * 1000
const VALID_CYCLES = new Set(['monthly', 'yearly'])

export const ROI_DEFAULTS = Object.freeze({
  enabled: true,
  remindDaysBeforeRenewal: 3,
  idleThresholdDays: 14,
  lowRoiThreshold: 0.5,
})

export function normalizeRoiAdvisorConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const numberOr = (value, fallback, min, max = Number.MAX_SAFE_INTEGER) => {
    const n = Number(value)
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
  }
  return {
    enabled: src.enabled !== false,
    remindDaysBeforeRenewal: Math.floor(numberOr(src.remindDaysBeforeRenewal, ROI_DEFAULTS.remindDaysBeforeRenewal, 0, 90)),
    idleThresholdDays: Math.floor(numberOr(src.idleThresholdDays, ROI_DEFAULTS.idleThresholdDays, 1, 3650)),
    lowRoiThreshold: numberOr(src.lowRoiThreshold, ROI_DEFAULTS.lowRoiThreshold, 0, 10),
  }
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100
}

function round3(n) {
  return Math.round((Number(n) || 0) * 1000) / 1000
}

function parseDateMs(value) {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null
  const text = String(value).trim()
  if (!text) return null
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const ms = Date.parse(text + 'T00:00:00Z')
    return Number.isFinite(ms) ? ms : null
  }
  const ms = Date.parse(text)
  return Number.isFinite(ms) ? ms : null
}

function lastDayOfMonth(year, monthIndex) {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate()
}

function dateAtUtc(year, monthIndex, day) {
  const last = lastDayOfMonth(year, monthIndex)
  return Date.UTC(year, monthIndex, Math.min(Math.max(1, day), last))
}

function addPeriodClamped(baseMs, delta, anchorDay, cycle) {
  const base = new Date(baseMs)
  const totalMonths = base.getUTCFullYear() * 12 + base.getUTCMonth() + delta * (cycle === 'yearly' ? 12 : 1)
  const year = Math.floor(totalMonths / 12)
  const month = ((totalMonths % 12) + 12) % 12
  return dateAtUtc(year, month, anchorDay)
}

function dateText(ms) {
  if (!ms) return null
  try { return new Date(ms).toISOString().slice(0, 10) } catch { return null }
}

export function normalizeBillingMeta(raw, extra = {}) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const pick = (key) => (src[key] !== undefined ? src[key] : extra[key])
  const rawCost = pick('monthlyCostUsd') !== undefined ? pick('monthlyCostUsd') : pick('monthlyCost')
  let monthlyCostUsd = null
  if (rawCost !== null && rawCost !== undefined && rawCost !== '') {
    const n = Number(rawCost)
    if (Number.isFinite(n) && n >= 0) monthlyCostUsd = round2(n)
  }
  const cycleRaw = String(pick('billingCycle') || 'monthly').toLowerCase()
  const billingCycle = VALID_CYCLES.has(cycleRaw) ? cycleRaw : 'monthly'
  const dayNum = Number(pick('renewalDay'))
  const renewalDay = Number.isInteger(dayNum) && dayNum >= 1 && dayNum <= 31 ? dayNum : null
  const nextRenewalRaw = pick('nextRenewalDate')
  const nextRenewalDate = parseDateMs(nextRenewalRaw)
  const currency = String(pick('currency') || 'USD').trim().toUpperCase().slice(0, 3) || 'USD'
  return {
    monthlyCostUsd,
    currency,
    billingCycle,
    renewalDay,
    nextRenewalDate: nextRenewalDate ? dateText(nextRenewalDate) : null,
    autoRenew: pick('autoRenew') !== false,
    notes: String(pick('notes') ?? pick('billingNotes') ?? '').trim().slice(0, 500),
    lastRemindedCycle: String(pick('lastRemindedCycle') || '').slice(0, 80) || null,
  }
}

export function validateBillingMetaPatch(patch) {
  const src = patch && typeof patch === 'object' ? patch : {}
  if (src.monthlyCostUsd !== undefined && src.monthlyCostUsd !== null && src.monthlyCostUsd !== '') {
    const n = Number(src.monthlyCostUsd)
    if (!Number.isFinite(n) || n < 0) return { ok: false, error: 'monthlyCostUsd must be a non-negative number' }
  }
  if (src.billingCycle !== undefined && !VALID_CYCLES.has(String(src.billingCycle).toLowerCase())) {
    return { ok: false, error: 'billingCycle must be monthly or yearly' }
  }
  if (src.renewalDay !== undefined && src.renewalDay !== null && src.renewalDay !== '') {
    const n = Number(src.renewalDay)
    if (!Number.isInteger(n) || n < 1 || n > 31) return { ok: false, error: 'renewalDay must be an integer between 1 and 31' }
  }
  if (src.nextRenewalDate !== undefined && src.nextRenewalDate !== null && src.nextRenewalDate !== '') {
    if (!parseDateMs(src.nextRenewalDate)) return { ok: false, error: 'nextRenewalDate must be an ISO date or epoch milliseconds' }
  }
  return { ok: true }
}

export function mergeBillingMeta(current, patch, extra = {}) {
  const checked = validateBillingMetaPatch(patch)
  if (!checked.ok) return checked
  const base = normalizeBillingMeta(current, extra)
  const src = patch && typeof patch === 'object' ? patch : {}
  const merged = { ...base }
  for (const key of ['monthlyCostUsd', 'currency', 'billingCycle', 'renewalDay', 'nextRenewalDate', 'autoRenew', 'notes']) {
    if (src[key] !== undefined) merged[key] = src[key]
  }
  if (src.monthlyCostUsd === null) merged.monthlyCostUsd = null
  if (src.renewalDay === null) merged.renewalDay = null
  if (src.nextRenewalDate === null) merged.nextRenewalDate = null
  return { ok: true, billingMeta: normalizeBillingMeta(merged, extra) }
}

function resolveMeta(slot = {}, account = {}) {
  const metaSource = (account && account.billingMeta && typeof account.billingMeta === 'object')
    ? account.billingMeta
    : (slot && slot.billingMeta && typeof slot.billingMeta === 'object' ? slot.billingMeta : {})
  const top = {
    monthlyCostUsd: account.monthlyCostUsd ?? slot.monthlyCostUsd ?? slot.monthlyCost,
    currency: account.currency ?? slot.currency,
    billingCycle: account.billingCycle ?? slot.billingCycle,
    renewalDay: account.renewalDay ?? slot.renewalDay,
    nextRenewalDate: account.nextRenewalDate ?? slot.nextRenewalDate,
    autoRenew: account.autoRenew ?? slot.autoRenew,
    notes: account.notes ?? slot.notes ?? slot.billingNotes,
  }
  return normalizeBillingMeta({ ...top, ...metaSource }, top)
}

function accountSinceMs(meta, slot = {}, account = {}) {
  const candidates = [
    slot.addedAt, slot.createdAt, slot.connectedAt,
    account.createdAt, account.addedAt, account.connectedAt,
    meta.connectedAt, meta.addedAt,
  ]
  for (const value of candidates) {
    const ms = parseDateMs(value)
    if (ms) return ms
  }
  return null
}

export function computeRenewalPeriod(meta = {}, nowMs = Date.now()) {
  const cycle = meta.billingCycle === 'yearly' ? 'yearly' : 'monthly'
  const now = new Date(nowMs)
  let periodEnd = null
  let anchorDay = null
  const explicitNext = parseDateMs(meta.nextRenewalDate)
  if (explicitNext) {
    const anchor = new Date(explicitNext)
    anchorDay = anchor.getUTCDate()
    periodEnd = explicitNext
    let guard = 0
    while (periodEnd <= nowMs && guard < 1000) {
      periodEnd = addPeriodClamped(periodEnd, 1, anchorDay, cycle)
      guard += 1
    }
  } else if (meta.renewalDay) {
    anchorDay = Math.min(31, Math.max(1, Number(meta.renewalDay) || 1))
    periodEnd = dateAtUtc(now.getUTCFullYear(), now.getUTCMonth(), anchorDay)
    let guard = 0
    while (periodEnd <= nowMs && guard < 1000) {
      periodEnd = addPeriodClamped(periodEnd, 1, anchorDay, cycle)
      guard += 1
    }
  } else {
    const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)
    periodEnd = cycle === 'yearly'
      ? Date.UTC(now.getUTCFullYear() + 1, now.getUTCMonth(), 1)
      : Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)
    return {
      periodStart: cycle === 'yearly' ? Date.UTC(now.getUTCFullYear(), 0, 1) : start,
      periodEnd,
      daysInPeriod: Math.max(1, Math.round((periodEnd - (cycle === 'yearly' ? Date.UTC(now.getUTCFullYear(), 0, 1) : start)) / DAY_MS)),
      cycle,
      anchorDay: null,
      explicitNext: false,
    }
  }
  const periodStart = addPeriodClamped(periodEnd, -1, anchorDay || new Date(periodEnd).getUTCDate(), cycle)
  return {
    periodStart,
    periodEnd,
    daysInPeriod: Math.max(1, Math.round((periodEnd - periodStart) / DAY_MS)),
    cycle,
    anchorDay,
    explicitNext: Boolean(explicitNext),
  }
}

function rowTokens(row) {
  const prompt = Number(row.inputTokens || (row.tokens && row.tokens.prompt) || 0) || 0
  const completion = Number(row.outputTokens || (row.tokens && row.tokens.completion) || 0) || 0
  const cacheRead = Number(row.cacheReadTokens || (row.tokens && row.tokens.cacheRead) || 0) || 0
  return { prompt, completion, cacheRead }
}

function rowEquivalentCost(row) {
  const { prompt, completion, cacheRead } = rowTokens(row)
  const rates = lookupTokenRate(row.model || 'default')
  return (prompt * rates.prompt + completion * rates.completion + cacheRead * rates.cacheRead) / 1_000_000
}

/**
 * @param {any} [input]
 */
export function computeAccountRoi(input = {}) {
  const { slot = {}, account = {}, historyRows = [], config = {}, nowMs = Date.now() } = /** @type {any} */ (input)
  const cfg = normalizeRoiAdvisorConfig(config)
  const ref = slot.ref || account.ref || account.id || ''
  const provider = slot.provider || account.provider || ''
  const meta = resolveMeta(slot, account)
  const period = computeRenewalPeriod(meta, nowMs)
  const rows = (Array.isArray(historyRows) ? historyRows : []).filter((row) => {
    if (!row || typeof row !== 'object') return false
    const rowRef = row.ref || row.accountRef
    return rowRef === ref && Number(row.ts) >= period.periodStart && Number(row.ts) <= nowMs
  })
  const allRows = (Array.isArray(historyRows) ? historyRows : []).filter((row) => row && (row.ref || row.accountRef) === ref)
  let apiEquivalentUsd = 0
  const activeDays = new Set()
  for (const row of rows) {
    apiEquivalentUsd += rowEquivalentCost(row)
    if (row.ts) activeDays.add(new Date(Number(row.ts)).toISOString().slice(0, 10))
  }
  apiEquivalentUsd = round2(apiEquivalentUsd)
  const lastRow = allRows.reduce((max, row) => Math.max(max, Number(row.ts) || 0), 0)
  const lastUsedAt = lastRow || Number(account.lastUsedAt || slot.lastUsedAt || 0) || 0
  const daysSinceLastUse = lastUsedAt > 0 ? Math.max(0, Math.floor((nowMs - lastUsedAt) / DAY_MS)) : null
  const since = accountSinceMs(meta, slot, account)
  const accountAgeDays = since ? Math.max(0, Math.floor((nowMs - since) / DAY_MS)) : null
  const activeSince = since ? Math.max(period.periodStart, since) : period.periodStart
  const periodMs = period.periodEnd - period.periodStart
  const partialPeriod = Boolean(since && since > period.periodStart && (nowMs - activeSince) < Math.min(14 * DAY_MS, periodMs / 2))
  const priced = meta.monthlyCostUsd !== null && meta.monthlyCostUsd !== undefined
  const free = priced && meta.monthlyCostUsd === 0
  const cycleCostUsd = priced ? (meta.billingCycle === 'yearly' ? round2(meta.monthlyCostUsd * 12) : round2(meta.monthlyCostUsd)) : 0
  const actualPaidUsd = priced && !free ? cycleCostUsd : 0
  const roiMultiplier = priced && !free && actualPaidUsd > 0 ? round3(apiEquivalentUsd / actualPaidUsd) : null
  let verdict = 'unpriced'
  let verdictReason = 'monthly_cost_missing'
  if (free) {
    verdict = 'free'
    verdictReason = 'free_plan'
  } else if (priced && actualPaidUsd > 0) {
    const idleDays = daysSinceLastUse !== null ? daysSinceLastUse : accountAgeDays
    const idle = idleDays !== null && idleDays > cfg.idleThresholdDays
    if (roiMultiplier >= 2) { verdict = 'high_value'; verdictReason = 'roi_high' }
    else if (roiMultiplier >= 1) { verdict = 'pays_for_itself'; verdictReason = 'roi_paid' }
    else if (roiMultiplier >= 0.3 && !idle) { verdict = 'underutilized'; verdictReason = 'roi_low' }
    else { verdict = 'idle_cancel_candidate'; verdictReason = idle ? 'idle_account' : 'roi_very_low' }
    if (partialPeriod && (verdict === 'idle_cancel_candidate' || verdict === 'underutilized')) {
      verdict = 'pays_for_itself'
      verdictReason = 'partial_first_period'
    }
  }
  const renewalInDays = period.periodEnd ? Math.max(0, Math.ceil((period.periodEnd - nowMs) / DAY_MS)) : null
  return {
    ref,
    provider,
    label: slot.label || account.label || account.email || ref,
    currency: meta.currency,
    billingCycle: meta.billingCycle,
    monthlyCostUsd: meta.monthlyCostUsd,
    actualPaidUsd,
    apiEquivalentUsd,
    roiMultiplier,
    daysSinceLastUse,
    activeDaysCount: activeDays.size,
    accountAgeDays,
    partialPeriod,
    verdict,
    verdictReason,
    lowRoi: priced && !free && roiMultiplier !== null && roiMultiplier < cfg.lowRoiThreshold,
    renewalDay: meta.renewalDay,
    nextRenewalDate: dateText(period.periodEnd),
    nextRenewalAt: period.periodEnd,
    renewalInDays,
    periodStart: dateText(period.periodStart),
    periodEnd: dateText(period.periodEnd),
    autoRenew: meta.autoRenew,
    notes: meta.notes,
  }
}

export function upcomingRenewals(rows = [], nowMs = Date.now(), days = 7) {
  const limit = nowMs + Math.max(0, Number(days) || 0) * DAY_MS
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => row && row.monthlyCostUsd > 0 && row.autoRenew !== false && row.nextRenewalAt && row.nextRenewalAt >= nowMs && row.nextRenewalAt <= limit)
    .sort((a, b) => a.nextRenewalAt - b.nextRenewalAt)
}

export function calculateSubscriptionRoi({ slots = [], accounts = [], historyRows = [], config = {}, nowMs = Date.now() } = {}) {
  const cfg = normalizeRoiAdvisorConfig(config)
  const accountByRef = new Map()
  for (const account of Array.isArray(accounts) ? accounts : []) {
    if (account && account.ref) accountByRef.set(account.ref, account)
  }
  const rows = []
  for (const slot of Array.isArray(slots) ? slots : []) {
    if (!slot || !slot.provider) continue
    const ref = slot.ref || ((slot.provider || '').toUpperCase() + '_OAUTH_' + (slot.index || 1))
    const account = accountByRef.get(ref) || {}
    const row = computeAccountRoi({ slot: { ...slot, ref }, account, historyRows, config: cfg, nowMs })
    rows.push(row)
  }
  for (const account of Array.isArray(accounts) ? accounts : []) {
    if (!account || !account.ref) continue
    if (rows.some((row) => row.ref === account.ref)) continue
    rows.push(computeAccountRoi({ slot: { provider: account.provider, index: account.index, ref: account.ref, ...account }, account, historyRows, config: cfg, nowMs }))
  }
  const priced = rows.filter((row) => row.monthlyCostUsd !== null && row.monthlyCostUsd !== undefined && row.monthlyCostUsd > 0)
  const actualPaidUsd = round2(priced.reduce((sum, row) => sum + row.actualPaidUsd, 0))
  const apiEquivalentUsd = round2(priced.reduce((sum, row) => sum + row.apiEquivalentUsd, 0))
  const totals = {
    actualPaidUsd,
    apiEquivalentUsd,
    netSavingsUsd: round2(apiEquivalentUsd - actualPaidUsd),
    roiMultiplier: actualPaidUsd > 0 ? round3(apiEquivalentUsd / actualPaidUsd) : null,
    pricedCount: priced.length,
    unpricedCount: rows.filter((row) => row.monthlyCostUsd === null || row.monthlyCostUsd === undefined).length,
    freeCount: rows.filter((row) => row.verdict === 'free').length,
    idleCancelCandidates: rows.filter((row) => row.verdict === 'idle_cancel_candidate').length,
    underutilizedCount: rows.filter((row) => row.verdict === 'underutilized').length,
  }
  return {
    generatedAt: new Date(nowMs).toISOString(),
    config: cfg,
    accounts: rows,
    totals,
    upcomingRenewals: upcomingRenewals(rows, nowMs, 7),
  }
}

const remindedCycles = new Set()

export function renewalCycleKey(row) {
  return String(row && row.ref || '') + ':' + String(row && row.nextRenewalDate || '')
}

export function evaluateRenewalReminders({ rows = [], config = {}, nowMs = Date.now(), reminded = remindedCycles } = {}) {
  const cfg = normalizeRoiAdvisorConfig(config)
  if (!cfg.enabled) return []
  const out = []
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || !row.nextRenewalAt) continue
    if (row.verdict !== 'idle_cancel_candidate' && row.verdict !== 'underutilized') continue
    if (row.monthlyCostUsd === null || row.monthlyCostUsd === undefined || row.monthlyCostUsd <= 0) continue
    const daysUntil = Math.ceil((row.nextRenewalAt - nowMs) / DAY_MS)
    if (daysUntil < 0 || daysUntil > cfg.remindDaysBeforeRenewal) continue
    const cycleKey = renewalCycleKey(row)
    if (reminded.has(cycleKey)) continue
    out.push({
      ref: row.ref,
      provider: row.provider,
      label: row.label,
      cycleKey,
      verdict: row.verdict,
      nextRenewalDate: row.nextRenewalDate,
      daysUntil,
      monthlyCostUsd: row.monthlyCostUsd,
      roiMultiplier: row.roiMultiplier,
      message: 'Subscription ' + (row.label || row.ref) + ' renews in ' + daysUntil + ' day(s) with verdict ' + row.verdict,
    })
  }
  return out
}

export function emitRenewalReminders({ rows = [], config = {}, nowMs = Date.now(), notify = null, reminded = remindedCycles } = {}) {
  const reminders = evaluateRenewalReminders({ rows, config, nowMs, reminded })
  for (const reminder of reminders) {
    if (typeof notify === 'function') {
      try { notify(reminder) } catch (err) { return { ok: false, reminders, error: String(err && err.message || err) } }
    }
    reminded.add(reminder.cycleKey)
  }
  return { ok: true, reminders }
}

export function resetRoiReminderStateForTests() {
  remindedCycles.clear()
}
