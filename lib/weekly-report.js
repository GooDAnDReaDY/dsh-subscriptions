import { calculateSavingsReport } from './pricing.js'
import { calculateSubscriptionRoi } from './subscription-roi.js'

const DAY_MS = 24 * 60 * 60 * 1000

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100
}

function topKey(counts) {
  let best = ''
  let bestCount = 0
  for (const [key, count] of Object.entries(counts || {})) {
    if (count > bestCount) { best = key; bestCount = count }
  }
  return best ? { key: best, count: bestCount } : null
}

/**
 * #1179: seven-day value report built from request history plus the persisted
 * daily buckets. The daily series is authoritative for the chart; pricing comes
 * from the existing savings report so the numbers match the account cards.
 *
 * @param {{historyRows?: any[], slots?: any[], accounts?: any[], daily?: any[], nowMs?: number}} [input]
 */
export function buildWeeklyReport(input = {}) {
  const { historyRows = [], slots = [], accounts, daily = [], nowMs = Date.now() } = input
  const cutoff = nowMs - 7 * DAY_MS
  const rows = (Array.isArray(historyRows) ? historyRows : []).filter((r) => r && r.ts >= cutoff && r.ts <= nowMs)
  // #1205: slots include providers the user has not configured yet. Once the
  // caller has the authoritative account list, only configured accounts can
  // contribute a subscription fee; an empty list means zero, not the $20 guess.
  const hasAccounts = Array.isArray(accounts)
  const costBasis = hasAccounts
    ? accounts.filter((account) => account && account.configured === true).map((account) => ({
      provider: account.provider,
      monthlyCost: account.monthlyCost,
    }))
    : slots
  const savings = /** @type {any} */ (calculateSavingsReport(rows, costBasis, {
    nowMs,
    fallbackMonthlyCost: hasAccounts ? 0 : undefined,
  }))
  const totals = savings.timeframes['7d']
  const monthlyCost = round2(totals.subscriptionCost)
  const weeklyCost = round2(monthlyCost * 7 / 30)
  const roi = weeklyCost > 0 ? Math.round((totals.equivalentCost / weeklyCost) * 100) / 100 : null

  const byProvider = {}
  const byModel = {}
  let errors = 0
  let fallbacks = 0
  for (const row of rows) {
    if (row.provider) byProvider[row.provider] = (byProvider[row.provider] || 0) + 1
    if (row.model) byModel[row.model] = (byModel[row.model] || 0) + 1
    if (row.outcome === 'error' || Number(row.status) >= 400) errors++
    if (row.kind === 'cascade' || row.outcome === 'fallback'
      || (row.decisionTrace && row.decisionTrace.finalOutcome === 'cascade_fallback')) fallbacks++
  }

  const days = Array.isArray(daily) && daily.length
    ? daily.slice(-7)
    : buildFallbackDays(rows, nowMs)
  const cacheTotal = (Number(totals.promptTokens) || 0) + (Number(totals.cacheReadTokens) || 0)
  const cacheHitRate = cacheTotal > 0
    ? Math.round(((Number(totals.cacheReadTokens) || 0) / cacheTotal) * 1000) / 10
    : 0
  const savedTokens = Number(totals.cacheReadTokens) || 0
  const savedUsd = Number(totals.cacheSavingsCost) || 0
  const subscriptionRoi = calculateSubscriptionRoi({
    slots: Array.isArray(slots) ? slots : [],
    accounts: hasAccounts ? accounts : [],
    historyRows: Array.isArray(historyRows) ? historyRows : [],
    nowMs,
  })

  return {
    generatedAt: new Date(nowMs).toISOString(),
    windowDays: 7,
    totals: {
      requests: totals.requests,
      errors,
      fallbacks,
      promptTokens: totals.promptTokens,
      completionTokens: totals.completionTokens,
      cacheReadTokens: totals.cacheReadTokens,
      cacheHitRate,
      savedTokens,
      savedUsd,
      equivalentCost: totals.equivalentCost,
      cacheSavingsCost: totals.cacheSavingsCost,
      monthlyCost,
      weeklyCost,
      roi,
      roiLabel: roi == null ? 'n/a' : roi + 'x',
    },
    topProvider: topKey(byProvider),
    topModel: topKey(byModel),
    byProvider: savings.byProvider,
    byAccount: savings.byAccount,
    roi: subscriptionRoi.accounts,
    roiSummary: subscriptionRoi.totals,
    upcomingRenewals: subscriptionRoi.upcomingRenewals,
    days: days.map((d) => ({
      day: d.day,
      requests: Number(d.requests) || 0,
      errors: Number(d.errors) || 0,
      fallbacks: Number(d.fallbacks) || 0,
      tokens: (Number(d.promptTokens) || 0) + (Number(d.completionTokens) || 0) + (Number(d.cacheReadTokens) || 0),
    })),
  }
}

/** Used by tests and old stores that have no daily file yet. */
export function buildFallbackDays(rows, nowMs = Date.now()) {
  const out = []
  for (let i = 6; i >= 0; i--) {
    const day = new Date(nowMs - i * DAY_MS).toISOString().slice(0, 10)
    out.push({ day, requests: 0, errors: 0, fallbacks: 0, promptTokens: 0, completionTokens: 0, cacheReadTokens: 0 })
  }
  const index = new Map(out.map((d) => [d.day, d]))
  for (const row of rows) {
    const day = new Date(row.ts).toISOString().slice(0, 10)
    const bucket = index.get(day)
    if (!bucket) continue
    bucket.requests++
    if (row.outcome === 'error' || Number(row.status) >= 400) bucket.errors++
    if (row.kind === 'cascade' || row.outcome === 'fallback'
      || (row.decisionTrace && row.decisionTrace.finalOutcome === 'cascade_fallback')) bucket.fallbacks++
    bucket.promptTokens += Number(row.inputTokens || 0)
    bucket.completionTokens += Number(row.outputTokens || 0)
    bucket.cacheReadTokens += Number(row.cacheReadTokens || 0)
  }
  return out
}

export function formatWeeklyReport(report) {
  if (!report) return 'no weekly data'
  const t = report.totals
  const lines = [
    'last 7 days: ' + t.requests + ' requests · ' + t.errors + ' errors · ' + t.fallbacks + ' fallbacks',
    'tokens: ' + (t.promptTokens + t.completionTokens + t.cacheReadTokens) + ' (prompt ' + t.promptTokens + ', completion ' + t.completionTokens + ', cache read ' + t.cacheReadTokens + ')',
    'prompt cache: hit rate ' + (Number(t.cacheHitRate) || 0) + '% · saved ' + (Number(t.savedTokens) || 0) + ' tokens / $' + (Number(t.savedUsd) || 0).toFixed(2),
    'API-equivalent: $' + t.equivalentCost.toFixed(2) + ' · subscription/week: $' + t.weeklyCost.toFixed(2) + ' · ROI: ' + t.roiLabel,
  ]
  if (report.topProvider) lines.push('top provider: ' + report.topProvider.key + ' (' + report.topProvider.count + ')')
  if (report.topModel) lines.push('top model: ' + report.topModel.key + ' (' + report.topModel.count + ')')
  if (Array.isArray(report.roi) && report.roi.length) {
    const priced = report.roi.filter((row) => row.monthlyCostUsd != null && row.monthlyCostUsd > 0)
    if (priced.length) {
      lines.push('ROI by subscription: ' + priced.map((row) => (row.provider || row.ref) + ' paid $' + row.actualPaidUsd.toFixed(2) + ' / API $' + row.apiEquivalentUsd.toFixed(2) + ' / ' + (row.roiMultiplier == null ? 'n/a' : row.roiMultiplier + 'x') + ' (' + row.verdict + ')').join('; '))
    }
  }
  if (Array.isArray(report.upcomingRenewals) && report.upcomingRenewals.length) {
    lines.push('upcoming renewals: ' + report.upcomingRenewals.map((row) => (row.label || row.ref) + ' ' + row.nextRenewalDate).join(', '))
  }
  return lines.join('\n')
}
