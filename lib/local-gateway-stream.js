import { ignoreError } from './catch-log.js'
import {
  writeSse,
  gatewayError,
  sanitizeGatewayError,
  completionId,
  normalizeUsage,
  mapOpenAiFinish,
  mapAnthropicStop,
} from './local-gateway-protocol.js'
import { ResponsesStreamEmitter } from './local-gateway-responses.js'

function endResponse(res, label) {
  try { res.end() } catch (err) { ignoreError('local-gateway.js: ' + label, err) }
}

export async function streamGatewayOptions(gateway, options, auth, route, res, format, body) {
  if (!gateway.adapter || typeof gateway.adapter.stream !== 'function') throw gatewayError(503, 'gateway_unavailable', 'subscription adapter is unavailable')
  const streaming = body.stream === true
  const openAi = format === 'openai'
  const anthropic = format === 'anthropic'
  const responses = format === 'responses'
  if (streaming) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-content-type-options': 'nosniff',
    })
  }
  const started = gateway.now()
  const idPrefix = anthropic ? 'msg_' : responses ? 'resp_' : 'chatcmpl_'
  const id = completionId(idPrefix)
  const model = route.model
  if (auth && auth._meta) {
    auth._meta.model = model
    auth._meta.provider = route.provider
  }
  const iterator = gateway.adapter.stream(options)[Symbol.asyncIterator]()
  const created = Math.floor(gateway.now() / 1000)
  const emitter = responses ? new ResponsesStreamEmitter(res, { id, model, createdAt: created, request: body }) : null
  const state = {
    text: '', reasoning: '', toolCalls: new Map(), usage: null, finish: { kind: 'stop' },
    blocks: new Map(), nextBlock: 0, sawTool: false, sawChunk: false, ttftMs: null,
  }
  const markMeaningful = () => {
    if (state.ttftMs != null) return
    state.ttftMs = Math.max(0, gateway.now() - started)
    if (auth && auth._meta) auth._meta.ttftMs = state.ttftMs
  }
  if (streaming && openAi) {
    writeSse(res, null, {
      id, object: 'chat.completion.chunk', created,
      model,
      choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
    })
  } else if (streaming && anthropic) {
    writeSse(res, 'message_start', {
      type: 'message_start',
      message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
    })
  } else if (streaming && emitter) {
    emitter.start()
  }
  const ensureBlock = (chunkIndex, type, chunk) => {
    const key = chunkIndex + ':' + type
    let block = state.blocks.get(key)
    if (block) return block
    const blockIndex = state.nextBlock++
    block = { index: blockIndex, key, type, started: false, text: '', thinking: '', id: '', name: '', args: '', closed: false }
    state.blocks.set(key, block)
    if (streaming && anthropic) {
      block.started = true
      const contentBlock = type === 'text'
        ? { type: 'text', text: '' }
        : type === 'thinking'
          ? { type: 'thinking', thinking: '' }
          : { type: 'tool_use', id: String(chunk.id || 'toolu_' + blockIndex), name: String(chunk.name || ''), input: {} }
      writeSse(res, 'content_block_start', { type: 'content_block_start', index: blockIndex, content_block: contentBlock })
    } else if (streaming && emitter) {
      if (type === 'text') emitter.ensureMessage(block)
      else if (type === 'thinking') emitter.ensureReasoning(block)
      else emitter.ensureTool(block)
    }
    return block
  }
  let streamError = null
  try {
    while (true) {
      const next = await iterator.next()
      if (next.done) break
      if (options.signal && options.signal.aborted) break
      const chunk = next.value
      if (!chunk || typeof chunk !== 'object') continue
      state.sawChunk = true
      if (chunk.type === 'block-start') {
        if (chunk.blockType === 'text') ensureBlock(chunk.index, 'text', chunk)
        else if (chunk.blockType === 'reasoning') ensureBlock(chunk.index, 'thinking', chunk)
        else if (chunk.blockType === 'tool-call') {
          const block = ensureBlock(chunk.index, 'tool', chunk)
          state.sawTool = true
          if (!block.id && chunk.id) block.id = String(chunk.id)
          if (!block.name && chunk.name) block.name = String(chunk.name)
        }
        continue
      }
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        const block = ensureBlock(chunk.index, 'text', chunk)
        block.text += chunk.text
        state.text += chunk.text
        markMeaningful()
        if (streaming) {
          if (openAi) writeOpenAiDelta(res, gateway, { id, model, delta: { content: chunk.text } })
          else if (anthropic) writeSse(res, 'content_block_delta', { type: 'content_block_delta', index: block.index, delta: { type: 'text_delta', text: chunk.text } })
          else emitter.textDelta(block, chunk.text)
        }
        continue
      }
      if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
        const block = ensureBlock(chunk.index, 'thinking', chunk)
        block.thinking += chunk.text
        state.reasoning += chunk.text
        markMeaningful()
        if (streaming) {
          if (openAi) writeOpenAiDelta(res, gateway, { id, model, delta: { reasoning_content: chunk.text } })
          else if (anthropic) writeSse(res, 'content_block_delta', { type: 'content_block_delta', index: block.index, delta: { type: 'thinking_delta', thinking: chunk.text } })
          else emitter.reasoningDelta(block, chunk.text)
        }
        continue
      }
      if (chunk.type === 'tool-call-delta') {
        state.sawTool = true
        const block = ensureBlock(chunk.index, 'tool', chunk)
        if (!block.id && chunk.id) block.id = String(chunk.id)
        if (!block.name && chunk.name) block.name = String(chunk.name)
        const fragment = typeof chunk.argumentsDelta === 'string' ? chunk.argumentsDelta : ''
        block.args += fragment
        if (fragment) markMeaningful()
        if (streaming) {
          if (openAi) {
            const toolIndex = [...state.blocks.values()].filter((row) => row.type === 'tool').indexOf(block)
            const deltaCall = { index: Math.max(0, toolIndex), id: block.id || ('call_' + block.index), type: 'function', function: { name: block.name || 'tool', arguments: fragment } }
            writeOpenAiDelta(res, gateway, { id, model, delta: { tool_calls: [deltaCall] } })
          } else if (anthropic) {
            if (fragment) writeSse(res, 'content_block_delta', { type: 'content_block_delta', index: block.index, delta: { type: 'input_json_delta', partial_json: fragment } })
          } else {
            emitter.toolDelta(block, fragment)
          }
        }
        continue
      }
      if (chunk.type === 'usage' && chunk.usage) {
        state.usage = normalizeUsage(chunk.usage)
        continue
      }
      if (chunk.type === 'finish') {
        state.finish = chunk.reason || { kind: 'stop' }
        if (state.finish.kind === 'error' || state.finish.failure) {
          const failure = state.finish.failure || {}
          streamError = gatewayError(Number(failure.status) || 502, failure.code || 'UPSTREAM_ERROR', failure.message || 'upstream stream failed')
        }
        break
      }
    }
    if (options.signal && options.signal.aborted) {
      if (streaming) {
        if (openAi) { writeSse(res, null, '[DONE]'); endResponse(res, 'end aborted openai stream') }
        else if (anthropic) { writeSse(res, 'message_stop', { type: 'message_stop' }); endResponse(res, 'end aborted anthropic stream') }
        else { emitter.fail(gatewayError(499, 'request_aborted', 'request cancelled')); endResponse(res, 'end aborted responses stream') }
        return { aborted: true }
      }
      throw gatewayError(499, 'request_aborted', 'request cancelled')
    }
    if (streamError) throw streamError
    if (!state.sawChunk) throw gatewayError(502, 'empty_stream', 'upstream returned an empty stream')
    if (state.usage) {
      const usage = gateway._recordUsage(auth.token, auth.clientId, model, state.usage)
      if (auth && auth._meta) {
        auth._meta.usage = usage
        auth._meta.costUsd = usage.costUsd || 0
      }
    }
    if (streaming) {
      if (openAi) finishOpenAiStream(res, gateway, state, id, model, body)
      else if (anthropic) finishAnthropicStream(res, state)
      else {
        emitter.finish({
          usage: state.usage || { input: 0, output: 0, total: 0 },
          text: state.text,
          reasoning: state.reasoning,
          toolCalls: [...state.blocks.values()].filter((block) => block.type === 'tool'),
          finishKind: state.finish && state.finish.kind,
        })
        endResponse(res, 'end responses stream')
      }
      return { aborted: false }
    }
    return buildResult(gateway, state, id, model, started)
  } catch (err) {
    if (streaming) {
      const safe = sanitizeGatewayError(err)
      if (openAi) {
        writeSse(res, null, { error: { message: safe.message, type: 'gateway_error', code: safe.code } })
        writeSse(res, null, '[DONE]')
      } else if (anthropic) {
        writeSse(res, 'error', { type: 'error', error: { type: safe.code, message: safe.message } })
        writeSse(res, 'message_stop', { type: 'message_stop' })
      } else {
        emitter.fail(safe)
      }
      endResponse(res, 'end failed stream')
      return { aborted: false, error: safe }
    }
    throw err
  } finally {
    try { await iterator.return?.() } catch (retErr) { ignoreError('local-gateway.js: close adapter stream', retErr) }
  }
}

function writeOpenAiDelta(res, gateway, { id, model, delta }) {
  writeSse(res, null, {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(gateway.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: null }],
  })
}

function finishOpenAiStream(res, gateway, state, id, model, body) {
  const finish = mapOpenAiFinish(state.finish && state.finish.kind)
  writeSse(res, null, {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(gateway.now() / 1000),
    model,
    choices: [{ index: 0, delta: {}, finish_reason: finish }],
  })
  if (state.usage && body.stream_options && body.stream_options.include_usage === true) {
    writeSse(res, null, {
      id,
      object: 'chat.completion.chunk',
      created: Math.floor(gateway.now() / 1000),
      model,
      choices: [],
      usage: { prompt_tokens: state.usage.input, completion_tokens: state.usage.output, total_tokens: state.usage.total },
    })
  }
  writeSse(res, null, '[DONE]')
  endResponse(res, 'end openai stream')
}

function finishAnthropicStream(res, state) {
  for (const block of state.blocks.values()) {
    if (!block.closed) {
      block.closed = true
      writeSse(res, 'content_block_stop', { type: 'content_block_stop', index: block.index })
    }
  }
  const stopReason = mapAnthropicStop(state.finish && state.finish.kind, state.sawTool)
  const output = state.usage ? state.usage.output : 0
  const input = state.usage ? state.usage.input : 0
  writeSse(res, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: output, input_tokens: input },
  })
  writeSse(res, 'message_stop', { type: 'message_stop' })
  endResponse(res, 'end anthropic stream')
}

function buildResult(gateway, state, id, model, started) {
  const finishKind = state.finish && state.finish.kind
  const tools = []
  for (const block of state.blocks.values()) {
    if (block.type !== 'tool') continue
    let input = {}
    try { input = block.args ? JSON.parse(block.args) : {} } catch { input = {} }
    tools.push({ id: block.id || ('call_' + block.index), name: block.name || 'tool', input, arguments: block.args || '{}' })
  }
  return {
    id,
    model,
    text: state.text,
    reasoning: state.reasoning,
    toolCalls: tools,
    usage: state.usage || { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    finishKind: finishKind || 'stop',
    ms: Math.max(0, gateway.now() - started),
    blocks: [...state.blocks.values()],
  }
}
