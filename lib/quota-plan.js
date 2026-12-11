const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

function round(n, digits = 1) {
  const f = 10 ** digits
  return Math.round((Number(n) || 0) * f) / f
}

/**
 * #1181: project a planned daily load onto the current quota window. The
 * observed burn rate is the only honest basis: with no recent traffic the
 * planner says so instead of inventing a number.
 *
 * @param {object} input
 * @param {object} input.forecast row from calculateQuotaForecast
 * @param {number} [input.requestsPerDay]
 * @param {number} [input.tokensPerRequest]
 * @param {number} [input.nowMs]
 */
export function planQuota({ forecast, requestsPerDay = 0, tokensPerRequest = 0, nowMs = Date.now() } = {}) {
  if (!forecast) return null
  const quotaPercent = forecast.quotaPercent == null ? null : Math.max(0, Math.min(100, Number(forecast.quotaPercent)))
  const tokens24h = Number(forecast.tokens24h) || 0
  const requests24h = Number(forecast.requests24h) || 0
  const plannedRequests = Math.max(0, Number(requestsPerDay) || 0)
  const perRequest = Math.max(0, Number(tokensPerRequest) || 0)
  const plannedTokensPerDay = plannedRequests * perRequest
  const resetAt = Number(forecast.resetAt) || null
  const msUntilReset = resetAt && resetAt > nowMs ? resetAt - nowMs : null

  let percentPerDay = null
  if (quotaPercent != null && quotaPercent < 100 && tokens24h > 0 && plannedTokensPerDay > 0) {
    const usedPercent = 100 - quotaPercent
    percentPerDay = (usedPercent / tokens24h) * plannedTokensPerDay
  }

  const daysToExhaustion = percentPerDay && percentPerDay > 0
    ? round(quotaPercent / percentPerDay, 2)
    : null
  const exhaustAt = daysToExhaustion == null ? null : nowMs + daysToExhaustion * DAY_MS
  const enoughUntilReset = daysToExhaustion == null || msUntilReset == null
    ? null
    : exhaustAt <= resetAt

  return {
    ref: forecast.ref,
    provider: forecast.provider,
    quotaPercent,
    resetAt,
    observed: {
      requests24h,
      tokens24h,
      burnRateTokensPerHour: Number(forecast.burnRateTokensPerHour) || 0,
      hoursToExhaustion: forecast.hoursToExhaustion == null ? null : Number(forecast.hoursToExhaustion),
      willExhaustBeforeReset: Boolean(forecast.willExhaustBeforeReset),
    },
    planned: {
      requestsPerDay: plannedRequests,
      tokensPerRequest: perRequest,
      tokensPerDay: plannedTokensPerDay,
      percentPerDay: percentPerDay == null ? null : round(percentPerDay, 2),
    },
    daysToExhaustion,
    exhaustAt,
    msUntilReset,
    enoughUntilReset,
    insufficientData: percentPerDay == null,
  }
}
