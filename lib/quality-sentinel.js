import { ignoreError } from './catch-log.js'

/**
 * #1268: Passive Quality Sentinel.
 *
 * Providers often keep answering HTTP 200 while the model quietly degrades:
 * malformed tool-call JSON, empty completions, streams cut by `length`, or a
 * generation speed several times below normal. Explicit-error breakers never
 * see those responses, so they keep receiving traffic as if healthy.
 *
 * This module keeps a rolling window of the last `windowSize` HTTP-200
 * responses per (vendor, model, accountRef) and turns them into a 0..1 quality
 * score plus a status. It stores numeric aggregates only: no prompts, no
 * completions, no identifiers beyond the account ref the router already uses.
 *
 * The score is deliberately soft. `penaltyWeight` caps how much of the
 * candidate weight a degraded account can lose, so rotation shifts traffic
 * toward healthy accounts while a degraded-but-only-available account still
 * serves requests.
 */

export const QUALITY_DEFAULTS = Object.freeze({
  enabled: true,
  windowSize: 30,
  minSamples: 5,
  degradedScoreThreshold: 0.7,
  tpsDropFactor: 0.35,
  penaltyWeight: 0.25,
})

const BASELINE_TTL_MS = 7 * 24 * 60 * 60 * 1000
const BASELINE_MAX_SAMPLES = 400
const MAX_WINDOWS = 1000
const MAX_BASELINES = 500
// #1268 edge case 3: 1-5 token replies are measured by the network, not by the
// model, so they never enter the tps baseline or the ratio.
const MIN_TPS_TOKENS = 5
// `finish_reason: length` on a tiny completion is a truncation signal; a long
// answer stopped by the output cap is a normal, requested stop.
export const SMALL_TRUNCATED_TOKENS = 256
const POOR_SCORE = 0.4

const WEIGHT_MALFORMED = 0.5
const WEIGHT_EMPTY = 0.5
const WEIGHT_TRUNCATED = 0.4
// A tps ratio below tpsDropFactor is already a degradation verdict, so the
// crossing itself costs enough to leave the healthy band.
const MIN_TPS_PENALTY = 0.35
const MAX_TPS_PENALTY = 0.8

/**
 * @typedef {{ at: number, malformedToolCall: number, emptyResponse: number, truncated: number, tps: number|null, outputTokens: number }} QualitySample
 * @typedef {{ vendor: string, model: string, accountRef: string, samples: QualitySample[], at: number }} QualityWindow
 */

const REASON_PRIORITY = /** @type {Array<[string, number]>} */ ([
  ['malformed_tool_calls', WEIGHT_MALFORMED],
  ['empty_responses', WEIGHT_EMPTY],
  ['truncated_responses', WEIGHT_TRUNCATED],
  ['tps_drop', MAX_TPS_PENALTY],
])

function clamp(value, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return min
  return Math.min(max, Math.max(min, number))
}

function toNumber(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

function rate(count, total) {
  return total > 0 ? count / total : 0
}

function median(values) {
  const sorted = values.filter((value) => Number.isFinite(value) && value > 0).sort((a, b) => a - b)
  if (!sorted.length) return null
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

function keyOf(...parts) {
  return parts.map((part) => String(part ?? '')).join('\u0000')
}

function normalizeConfig(config = {}) {
  const windowSize = Math.round(clamp(toNumber(config.windowSize, QUALITY_DEFAULTS.windowSize), 3, 200))
  return {
    enabled: config.enabled !== false,
    windowSize,
    minSamples: Math.round(clamp(toNumber(config.minSamples, QUALITY_DEFAULTS.minSamples), 1, windowSize)),
    degradedScoreThreshold: clamp(toNumber(config.degradedScoreThreshold, QUALITY_DEFAULTS.degradedScoreThreshold), 0.01, 0.99),
    tpsDropFactor: clamp(toNumber(config.tpsDropFactor, QUALITY_DEFAULTS.tpsDropFactor), 0.01, 1),
    penaltyWeight: clamp(toNumber(config.penaltyWeight, QUALITY_DEFAULTS.penaltyWeight), 0, 1),
  }
}

export function qualityStatusFor(score, degradedThreshold = QUALITY_DEFAULTS.degradedScoreThreshold) {
  if (score < POOR_SCORE) return 'poor'
  if (score < degradedThreshold) return 'degraded'
  return 'healthy'
}

export class QualitySentinel {
  constructor(config = {}) {
    this.config = normalizeConfig(config)
    /** @type {Map<string, QualityWindow>} */
    this.windows = new Map()
    /** @type {Map<string, { tps: number, at: number }[]>} */
    this.baselines = new Map()
  }

  configure(config = {}) {
    try {
      this.config = normalizeConfig({ ...this.config, ...config })
      for (const window of this.windows.values()) {
        if (window.samples.length > this.config.windowSize) {
          window.samples = window.samples.slice(-this.config.windowSize)
        }
      }
    } catch (err) {
      ignoreError('quality-sentinel.js: configure failed, keeping the previous policy', err)
    }
    return this.config
  }

  reset() {
    this.windows.clear()
    this.baselines.clear()
  }

  get enabled() {
    return this.config.enabled
  }

  _touchWindow(key, vendor, model, accountRef, nowMs) {
    let window = this.windows.get(key)
    if (window) {
      // Re-insert so the Map order is least-recently-used first.
      this.windows.delete(key)
    } else {
      window = { vendor, model, accountRef, samples: [], at: nowMs }
    }
    window.at = nowMs
    this.windows.set(key, window)
    if (this.windows.size > MAX_WINDOWS) {
      const oldest = this.windows.keys().next().value
      this.windows.delete(oldest)
    }
    return window
  }

  _baselineValues(vendor, model, nowMs) {
    const key = keyOf(vendor, model)
    const samples = this.baselines.get(key)
    if (!samples) return []
    const cutoff = nowMs - BASELINE_TTL_MS
    while (samples.length && samples[0].at < cutoff) samples.shift()
    if (!samples.length) {
      this.baselines.delete(key)
      return []
    }
    return samples.map((sample) => sample.tps)
  }

  _rememberBaseline(vendor, model, tps, nowMs) {
    const baselineMedian = median(this._baselineValues(vendor, model, nowMs))
    // A collapsed sample must not poison the reference it is compared against;
    // only normal-speed completions update the baseline.
    if (baselineMedian != null && tps < baselineMedian * this.config.tpsDropFactor) return
    const key = keyOf(vendor, model)
    let samples = this.baselines.get(key)
    if (!samples) {
      samples = []
      this.baselines.set(key, samples)
      if (this.baselines.size > MAX_BASELINES) {
        const oldest = this.baselines.keys().next().value
        this.baselines.delete(oldest)
      }
    }
    samples.push({ tps, at: nowMs })
    if (samples.length > BASELINE_MAX_SAMPLES) samples.splice(0, samples.length - BASELINE_MAX_SAMPLES)
  }

  /**
   * Record one completed exchange.
   *
   * @param {object} sample
   * @param {string} [sample.vendor]
   * @param {string} [sample.provider] alias for vendor
   * @param {string} [sample.model]
   * @param {string} [sample.accountRef]
   * @param {string} [sample.ref] alias for accountRef
   * @param {number} [sample.status] HTTP status; non-200 responses are ignored
   * @param {boolean} [sample.ok]
   * @param {boolean} [sample.malformedToolCall]
   * @param {boolean} [sample.emptyResponse]
   * @param {boolean} [sample.truncated]
   * @param {number} [sample.outputTokens]
   * @param {number|null} [sample.tps]
   * @param {number} [sample.nowMs]
   */
  record(sample = {}) {
    if (!this.config.enabled) return undefined
    try {
      const vendor = String(sample.vendor || sample.provider || '')
      const model = String(sample.model || '')
      const accountRef = String(sample.accountRef || sample.ref || '')
      if (!vendor || !model) return undefined
      const status = toNumber(sample.status, 200)
      if (status !== 200) return undefined
      const nowMs = toNumber(sample.nowMs, Date.now())
      const outputTokens = Math.max(0, Math.round(toNumber(sample.outputTokens, 0)))
      const tpsValue = sample.tps == null ? null : Number(sample.tps)
      // #1268 edge case 3: short replies measure the network, not the model.
      const tps = outputTokens > MIN_TPS_TOKENS && Number.isFinite(tpsValue) && tpsValue > 0 ? tpsValue : null
      const malformedToolCall = sample.malformedToolCall === true
      const emptyResponse = sample.emptyResponse === true
      const truncated = sample.truncated === true

      const key = keyOf(vendor, model, accountRef)
      const window = this._touchWindow(key, vendor, model, accountRef, nowMs)
      window.samples.push({
        at: nowMs,
        malformedToolCall: malformedToolCall ? 1 : 0,
        emptyResponse: emptyResponse ? 1 : 0,
        truncated: truncated ? 1 : 0,
        tps,
        outputTokens,
      })
      if (window.samples.length > this.config.windowSize) {
        window.samples.splice(0, window.samples.length - this.config.windowSize)
      }

      if (!malformedToolCall && !emptyResponse && !truncated && tps != null && outputTokens > MIN_TPS_TOKENS) {
        this._rememberBaseline(vendor, model, tps, nowMs)
      }
      return this.score(vendor, model, accountRef, nowMs)
    } catch (err) {
      // A monitoring signal must never break a request.
      ignoreError('quality-sentinel.js: record failed', err)
      return undefined
    }
  }

  /**
   * Current score for one (vendor, model, accountRef).
   *
   * @returns {{ score: number, status: string, reason: string|null, reasons: string[], multiplier: number, samples: number, signals: object }}
   */
  score(vendor, model, accountRef, nowMs = Date.now()) {
    const neutral = {
      score: 1,
      status: 'healthy',
      reason: null,
      reasons: [],
      multiplier: 1,
      samples: 0,
      signals: {
        malformedToolCallRate: 0,
        emptyResponseRate: 0,
        truncatedRate: 0,
        tpsRatio: null,
        tpsCurrent: null,
        tpsBaseline: null,
      },
    }
    if (!this.config.enabled) return { ...neutral, reason: 'disabled' }
    try {
      const key = keyOf(vendor, model, accountRef)
      const window = this.windows.get(key)
      const samples = window ? window.samples : []
      const total = samples.length
      if (total < this.config.minSamples) {
        // Cold start: a new account must not be punished for having no history.
        return { ...neutral, samples: total }
      }

      const malformedCount = samples.reduce((sum, item) => sum + item.malformedToolCall, 0)
      const emptyCount = samples.reduce((sum, item) => sum + item.emptyResponse, 0)
      const truncatedCount = samples.reduce((sum, item) => sum + item.truncated, 0)
      const malformedRate = rate(malformedCount, total)
      const emptyRate = rate(emptyCount, total)
      const truncatedRate = rate(truncatedCount, total)

      const baselineValues = this._baselineValues(String(vendor || ''), String(model || ''), nowMs)
      const baselineMedian = median(baselineValues)
      const currentMedian = median(samples.map((item) => item.tps))
      const canCompare = baselineMedian != null && baselineValues.length >= this.config.minSamples && currentMedian != null
      const tpsRatio = canCompare ? currentMedian / baselineMedian : null

      let score = 1
      const contributions = {
        malformed_tool_calls: malformedRate * WEIGHT_MALFORMED,
        empty_responses: emptyRate * WEIGHT_EMPTY,
        truncated_responses: truncatedRate * WEIGHT_TRUNCATED,
        tps_drop: 0,
      }
      if (tpsRatio != null && tpsRatio < this.config.tpsDropFactor) {
        const severity = Math.min(1, (this.config.tpsDropFactor - tpsRatio) / this.config.tpsDropFactor)
        contributions.tps_drop = MIN_TPS_PENALTY + (MAX_TPS_PENALTY - MIN_TPS_PENALTY) * severity
      }
      for (const value of Object.values(contributions)) score -= value
      score = clamp(Math.round(score * 1000) / 1000, 0, 1)

      const reasons = REASON_PRIORITY
        .filter(([name]) => contributions[name] > 0)
        .sort((left, right) => contributions[right[0]] - contributions[left[0]])
        .map(([name]) => name)
      const multiplier = clamp(1 - this.config.penaltyWeight * (1 - score), 0.05, 1)
      return {
        score,
        status: qualityStatusFor(score, this.config.degradedScoreThreshold),
        reason: reasons[0] ?? null,
        reasons,
        multiplier,
        samples: total,
        signals: {
          malformedToolCallRate: malformedRate,
          emptyResponseRate: emptyRate,
          truncatedRate,
          tpsRatio,
          tpsCurrent: currentMedian,
          tpsBaseline: baselineMedian,
        },
      }
    } catch (err) {
      ignoreError('quality-sentinel.js: score failed, returning neutral', err)
      return neutral
    }
  }

  /** Worst model score for an account, for the account card badge. */
  forAccount(accountRef, nowMs = Date.now()) {
    if (!this.config.enabled) return null
    let worst = null
    for (const window of this.windows.values()) {
      if (window.accountRef !== String(accountRef ?? '')) continue
      const info = this.score(window.vendor, window.model, window.accountRef, nowMs)
      if (info.samples < this.config.minSamples) continue
      const row = {
        vendor: window.vendor,
        model: window.model,
        score: info.score,
        status: info.status,
        reason: info.reason,
        samples: info.samples,
        signals: info.signals,
      }
      if (!worst || row.score < worst.score) worst = row
    }
    return worst
  }

  /** Rows for status/metrics surfaces. Numeric aggregates only. */
  snapshot({ limit = 200 } = {}) {
    if (!this.config.enabled) return []
    const rows = []
    for (const window of this.windows.values()) {
      const info = this.score(window.vendor, window.model, window.accountRef, window.at)
      rows.push({
        vendor: window.vendor,
        model: window.model,
        accountRef: window.accountRef,
        score: info.score,
        status: info.status,
        reason: info.reason,
        samples: info.samples,
        signals: info.signals,
      })
    }
    const max = Math.max(1, Math.round(toNumber(limit, 200)))
    return rows.sort((left, right) => left.score - right.score || String(left.accountRef).localeCompare(String(right.accountRef))).slice(0, max)
  }

  /** Highest-priority degradation reason for an account, or null. */
  reasonFor(vendor, model, accountRef, nowMs = Date.now()) {
    return this.score(vendor, model, accountRef, nowMs).reason
  }
}

export const defaultQualitySentinel = new QualitySentinel()
