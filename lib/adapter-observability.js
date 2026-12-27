import { ignoreError } from './catch-log.js'
import { defaultFlightRecorder } from './flight-recorder.js'
import { defaultQualitySentinel, SMALL_TRUNCATED_TOKENS } from './quality-sentinel.js'
import { defaultOtelExporter } from './otel-exporter.js'

const MAX_SSE_TAIL = 2048

/**
 * #1267/#1268: per-attempt instrumentation for the adapter. Kept out of
 * adapter.js so the request path stays below the module-size limit and both
 * signals share one view of the wire status, tool calls and SSE tail.
 */
export function createAttemptTracker({ provider, account, options = {}, opts = {}, deps = {} } = {}) {
  let httpStatus = 200
  let sawText = false
  let sawResponse = false
  let httpFailureRecorded = false
  let requestEndpoint = ''
  let requestMethod = 'POST'
  let responseHeaders = null
  let sseTail = ''
  const toolCalls = new Map()

  function malformedToolCall() {
    if (toolCalls.size === 0) return false
    const toolDefs = Array.isArray(opts.tools) ? opts.tools : []
    const allowedNames = new Set(toolDefs
      .map((tool) => tool && (tool.name || (tool.function && tool.function.name)))
      .filter(Boolean))
    for (const call of toolCalls.values()) {
      if (!call.name || (allowedNames.size > 0 && !allowedNames.has(call.name))) return true
      const args = String(call.args || '').trim()
      if (!args) continue
      try {
        JSON.parse(args)
      } catch (err) {
        ignoreError('adapter-observability.js: tool-call arguments are not valid JSON', err)
        return true
      }
    }
    return false
  }

  function recordFlight(input) {
    try {
      const recorder = deps.flightRecorder || defaultFlightRecorder
      if (!recorder || typeof recorder.recordFailure !== 'function') return
      recorder.recordFailure({
        vendor: provider,
        accountRef: account && account.ref,
        model: (opts && opts.model) || options.model,
        endpoint: requestEndpoint,
        method: requestMethod,
        messages: opts && opts.messages,
        tools: opts && opts.tools,
        responseHeaders,
        responseStatus: httpStatus,
        ...input,
      })
    } catch (err) {
      ignoreError('adapter-observability.js: flight recorder must not affect the response', err)
    }
  }

  return {
    noteResponse(url, init, res) {
      httpStatus = Number(res && res.status) || 200
      sawResponse = true
      requestEndpoint = String(url || '')
      requestMethod = String((init && init.method) || 'POST')
      responseHeaders = res && res.headers ? res.headers : null
      return httpStatus
    },

    captureErrorBody(text) {
      return text
    },

    noteChunk(chunk) {
      if (!chunk || typeof chunk !== 'object') return
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        if (chunk.text.trim()) sawText = true
        sseTail = (sseTail + chunk.text).slice(-MAX_SSE_TAIL)
      } else if (chunk.type === 'tool-call-delta') {
        const index = chunk.index ?? 0
        const call = toolCalls.get(index) || { name: '', args: '' }
        if (chunk.name) call.name = String(chunk.name)
        if (typeof chunk.argumentsDelta === 'string') call.args += chunk.argumentsDelta
        toolCalls.set(index, call)
      }
    },

    recordHttpFailure({ timings, errorBody } = {}) {
      if (httpFailureRecorded) return
      httpFailureRecorded = true
      recordFlight({
        reason: 'http_error',
        responseStatus: Number(httpStatus) || 0,
        responseHeaders,
        errorBody,
        timings: timings || {},
      })
    },

    finalize({ outcome, finishReason, outputTokens, tps, errorCaught, ttftMs, totalMs } = {}) {
      const malformed = malformedToolCall()
      if (outcome !== 'cancel' && sawResponse && httpStatus === 200) {
        const sentinel = deps.qualitySentinel || defaultQualitySentinel
        if (sentinel && typeof sentinel.record === 'function') {
          try {
            const finishKind = finishReason && typeof finishReason === 'object' ? finishReason.kind : finishReason
            const errorText = String((errorCaught && (errorCaught.message || errorCaught.code)) || '')
            const truncated = (finishKind === 'max-tokens' && outputTokens > 0 && outputTokens <= SMALL_TRUNCATED_TOKENS)
              || (outcome === 'error' && (/INCOMPLETE|terminated unexpectedly|stream finished with error/i.test(errorText)))
            sentinel.record({
              vendor: provider,
              model: (opts && opts.model) || options.model,
              accountRef: account && account.ref,
              status: httpStatus,
              malformedToolCall: malformed,
              emptyResponse: outcome !== 'error' && !sawText && toolCalls.size === 0,
              truncated,
              outputTokens,
              tps,
            })
          } catch (err) { ignoreError('adapter-observability.js: quality sentinel must not affect the response', err) }
        }
      }

      try {
        defaultOtelExporter.recordRequest({
          vendor: provider,
          model: (opts && opts.model) || options.model,
          status: httpStatus,
          outcome,
          ttftMs: ttftMs == null ? null : Math.max(0, Number(ttftMs) || 0),
          totalMs: Math.max(0, Number(totalMs) || 0),
          outputTokens: Number(outputTokens) || 0,
          fallbackIndex: Number(options && options._fallbackIndex) || 0,
          cacheHit: Boolean(options && options._cacheHit),
        })
      } catch (err) { ignoreError('adapter-observability.js: otel span must not affect the response', err) }

      if (outcome !== 'cancel' && !httpFailureRecorded) {
        const finishKind = finishReason && typeof finishReason === 'object' ? finishReason.kind : finishReason
        const errorText = String((errorCaught && (errorCaught.message || errorCaught.code)) || '')
        let reason = null
        if (malformed) reason = 'invalid_tool_call'
        else if (outcome === 'error' && !sawResponse) reason = 'network_error'
        else if (outcome === 'error' && httpStatus === 200
          && (finishKind === 'error' || /INCOMPLETE|terminated unexpectedly|stream finished with error/i.test(errorText))) {
          reason = 'sse_abort'
        }
        if (reason) {
          recordFlight({
            reason,
            responseStatus: sawResponse ? httpStatus : 0,
            timings: { ttftMs, totalMs },
            ...(reason === 'sse_abort' && sseTail ? { sseTail } : {}),
            error: errorCaught
              ? { code: errorCaught.code || errorCaught.name || '', message: errorCaught.message || String(errorCaught) }
              : { code: 'INVALID_TOOL_CALL', message: 'tool call arguments are invalid or the tool name is unknown' },
          })
        }
      }
    },
  }
}
