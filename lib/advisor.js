/**
 * #1182: deterministic subscription advice. Recommendations are derived from
 * measured data only; an empty or young profile produces no advice rather than
 * a guess. Nothing here changes configuration automatically.
 */

function num(value, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function push(list, seen, rec) {
  if (seen.has(rec.id)) return
  seen.add(rec.id)
  list.push(rec)
}

/**
 * @param {object} input
 * @param {object[]} input.accounts account rows from accountsView()
 * @param {object} input.weekly buildWeeklyReport() output
 * @param {object[]} input.incidents buildIncidentFeed() output
 * @param {number} [input.nowMs]
 */
export function buildAdvisor({ accounts = [], weekly = null, incidents = [], nowMs = Date.now() } = {}) {
  const configured = (Array.isArray(accounts) ? accounts : []).filter((a) => a && a.configured)
  const totals = (weekly && weekly.totals) || {}
  if (!configured.length || !num(totals.requests)) return []

  const out = []
  const seen = new Set()
  const byAccount = (weekly && weekly.byAccount) || {}

  for (const account of configured) {
    const ref = String(account.ref || '')
    const key = account.provider + ':' + (account.index || 1)
    if (account.isRevoked || account.authWarning || account.refreshError) {
      push(out, seen, {
        id: 'auth:' + key,
        severity: 'bad',
        code: 'repair_auth',
        provider: account.provider,
        index: account.index || 1,
        ref,
        action: 'reauth',
      })
      continue
    }
    if (num(account.cooldownUntil) > nowMs) {
      push(out, seen, {
        id: 'cooldown:' + key,
        severity: 'warn',
        code: 'account_cooldown',
        provider: account.provider,
        index: account.index || 1,
        ref,
        action: 'test',
      })
    }
    const usage = account.usagePercent == null ? null : num(account.usagePercent)
    if (usage != null && usage >= 90) {
      push(out, seen, {
        id: 'quota:' + key,
        severity: 'warn',
        code: 'account_quota',
        provider: account.provider,
        index: account.index || 1,
        ref,
        action: 'planner',
      })
    }
    const row = byAccount[ref]
    if (row && num(row.requests) >= 5) {
      const monthly = num(account.monthlyCost, 20)
      const projectedMonthlyValue = num(row.equivalentCost) * 30 / 7
      if (monthly > 0 && projectedMonthlyValue / monthly < 0.3) {
        push(out, seen, {
          id: 'roi:' + key,
          severity: 'info',
          code: 'low_roi',
          provider: account.provider,
          index: account.index || 1,
          ref,
          action: 'planner',
        })
      }
    }
  }

  const rateLimited = (Array.isArray(incidents) ? incidents : []).filter((i) => i && i.cause === 'rate_limit')
  const byProvider = {}
  for (const incident of rateLimited) byProvider[incident.provider] = (byProvider[incident.provider] || 0) + 1
  for (const [provider, count] of Object.entries(byProvider)) {
    if (count < 3) continue
    push(out, seen, {
      id: 'rate-limit:' + provider,
      severity: 'warn',
      code: 'rate_limit_cluster',
      provider,
      action: 'accounts',
      count,
    })
  }

  const requests = num(totals.requests)
  const errors = num(totals.errors)
  if (requests >= 10 && errors / requests >= 0.2) {
    push(out, seen, {
      id: 'error-rate',
      severity: 'warn',
      code: 'error_rate',
      provider: '',
      action: 'diagnostics',
      ratio: Math.round((errors / requests) * 100),
    })
  }

  return out.slice(0, 8)
}
