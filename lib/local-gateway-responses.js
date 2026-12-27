import { randomBytes } from 'node:crypto'
import { estimateRequestTokens } from './fallback-compactor.js'
import { normalizeAnthropicMessages, flattenSystem, writeSse } from './local-gateway-protocol.js'

function responseContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return content == null ? '' : String(content)
  const blocks = []
  for (const block of content) {
    if (typeof block === 'string') { blocks.push({ type: 'text', text: block }); continue }
    if (!block || typeof block !== 'object') continue
    if (block.type === 'input_image' || block.type === 'image_url' || block.type === 'image') {
      const url = block.image_url || block.url || (block.source && block.source.url) || ''
      if (url) blocks.push({ type: 'image_url', image_url: { url: String(url) } })
      continue
    }
    if (typeof block.text === 'string') blocks.push({ type: 'text', text: block.text })
  }
  if (!blocks.some((block) => block.type === 'image_url')) return blocks.map((block) => block.text).join('\n')
  return blocks
}

export function normalizeResponsesInput(input) {
  if (typeof input === 'string') return [{ role: 'user', content: input }]
  if (!Array.isArray(input)) return null
  const out = []
  for (const raw of input) {
    if (typeof raw === 'string') {
      out.push({ role: 'user', content: raw })
      continue
    }
    if (!raw || typeof raw !== 'object') continue
    if (raw.type === 'function_call') {
      const call = {
        id: String(raw.call_id || raw.id || 'call_' + randomBytes(4).toString('hex')),
        type: 'function',
        function: {
          name: String(raw.name || 'tool'),
          arguments: typeof raw.arguments === 'string' ? raw.arguments : JSON.stringify(raw.arguments || {}),
        },
      }
      const last = out[out.length - 1]
      if (last && last.role === 'assistant' && Array.isArray(last.tool_calls) && last.content == null) last.tool_calls.push(call)
      else out.push({ role: 'assistant', content: null, tool_calls: [call] })
      continue
    }
    if (raw.type === 'function_call_output') {
      const output = typeof raw.output === 'string' ? raw.output : JSON.stringify(raw.output ?? '')
      out.push({ role: 'tool', tool_call_id: String(raw.call_id || raw.id || ''), content: output })
      continue
    }
    if (raw.type === 'reasoning') continue
    if (!raw.role) continue
    const role = String(raw.role)
    out.push({ role, content: responseContent(raw.content) })
  }
  return out
}

export function countGatewayTokens(body = {}) {
  const useResponses = body && (body.input != null || body.instructions != null)
  const system = useResponses ? flattenSystem(body.instructions ?? body.system ?? '') : flattenSystem(body.system ?? '')
  const messages = useResponses ? normalizeResponsesInput(body.input) : normalizeAnthropicMessages(body.messages)
  if (!messages) return null
  const tools = Array.isArray(body.tools) ? body.tools : []
  const base = estimateRequestTokens(messages, tools)
  return Math.max(1, base + (system ? Math.ceil(system.length / 4) + 4 : 0))
}

function responsesOutput(result) {
  const output = []
  if (result.reasoning) {
    output.push({
      id: 'rs_' + randomBytes(8).toString('hex'),
      type: 'reasoning',
      status: 'completed',
      summary: [{ type: 'summary_text', text: result.reasoning }],
    })
  }
  if (result.text || !result.toolCalls.length) {
    output.push({
      id: 'msg_' + randomBytes(8).toString('hex'),
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: result.text || '', annotations: [] }],
    })
  }
  for (const call of result.toolCalls) {
    output.push({
      id: 'fc_' + randomBytes(8).toString('hex'),
      type: 'function_call',
      status: 'completed',
      call_id: call.id,
      name: call.name,
      arguments: call.arguments || '{}',
    })
  }
  return output
}

export function responsesUsage(usage) {
  const u = usage || {}
  return {
    input_tokens: Number(u.input) || 0,
    output_tokens: Number(u.output) || 0,
    total_tokens: Number(u.total) || (Number(u.input) || 0) + (Number(u.output) || 0),
    input_tokens_details: { cached_tokens: Number(u.cacheRead) || 0 },
    output_tokens_details: { reasoning_tokens: Number(u.reasoning) || 0 },
  }
}

export function buildResponsesResponse(result, { createdAt, request = {}, status = 'completed', error = null, incompleteDetails = null } = {}) {
  const output = responsesOutput(result)
  return {
    id: result.id,
    object: 'response',
    created_at: Number(createdAt) || 0,
    status,
    error,
    incomplete_details: incompleteDetails,
    instructions: request.instructions ?? null,
    max_output_tokens: request.max_output_tokens ?? request.max_tokens ?? null,
    model: result.model,
    output,
    output_text: result.text || '',
    parallel_tool_calls: request.parallel_tool_calls !== false,
    previous_response_id: request.previous_response_id ?? null,
    reasoning: { effort: request.reasoning && request.reasoning.effort ? String(request.reasoning.effort) : null, summary: null },
    store: false,
    temperature: request.temperature != null ? Number(request.temperature) : 1,
    text: request.text && typeof request.text === 'object' ? request.text : { format: { type: 'text' } },
    tool_choice: request.tool_choice ?? 'auto',
    tools: Array.isArray(request.tools) ? request.tools : [],
    top_p: request.top_p != null ? Number(request.top_p) : 1,
    truncation: request.truncation ?? 'disabled',
    usage: responsesUsage(result.usage),
  }
}

export class ResponsesStreamEmitter {
  constructor(res, { id, model, createdAt, request = {} }) {
    this.res = res
    this.id = id
    this.model = model
    this.createdAt = Number(createdAt) || 0
    this.request = request
    this.items = new Map()
    this.outputs = []
    this.seq = 0
  }
  _base(status) {
    return {
      id: this.id,
      object: 'response',
      created_at: this.createdAt,
      status,
      error: null,
      incomplete_details: null,
      instructions: this.request.instructions ?? null,
      max_output_tokens: this.request.max_output_tokens ?? this.request.max_tokens ?? null,
      model: this.model,
      output: [],
      output_text: '',
      parallel_tool_calls: this.request.parallel_tool_calls !== false,
      previous_response_id: this.request.previous_response_id ?? null,
      reasoning: { effort: this.request.reasoning && this.request.reasoning.effort ? String(this.request.reasoning.effort) : null, summary: null },
      store: false,
      temperature: this.request.temperature != null ? Number(this.request.temperature) : 1,
      text: this.request.text && typeof this.request.text === 'object' ? this.request.text : { format: { type: 'text' } },
      tool_choice: this.request.tool_choice ?? 'auto',
      tools: Array.isArray(this.request.tools) ? this.request.tools : [],
      top_p: this.request.top_p != null ? Number(this.request.top_p) : 1,
      truncation: this.request.truncation ?? 'disabled',
      usage: null,
    }
  }
  _emit(type, payload) {
    this.seq += 1
    writeSse(this.res, type, { type, sequence_number: this.seq, ...payload })
  }
  start() {
    this._emit('response.created', { response: this._base('in_progress') })
    this._emit('response.in_progress', { response: this._base('in_progress') })
  }
  _ensure(block, kind) {
    const key = block ? block.key : kind + ':' + this.outputs.length
    const existing = this.items.get(key)
    if (existing) return existing
    const outputIndex = this.outputs.length
    const item = kind === 'message'
      ? { id: 'msg_' + randomBytes(8).toString('hex'), type: 'message', status: 'in_progress', role: 'assistant', content: [] }
      : kind === 'reasoning'
        ? { id: 'rs_' + randomBytes(8).toString('hex'), type: 'reasoning', status: 'in_progress', summary: [] }
        : { id: 'fc_' + randomBytes(8).toString('hex'), type: 'function_call', status: 'in_progress', arguments: '', call_id: String(block && block.id || ('call_' + outputIndex)), name: String(block && block.name || 'tool') }
    const record = { key, outputIndex, item, kind, text: '', args: '', done: false }
    this.items.set(key, record)
    this.outputs.push(record)
    this._emit('response.output_item.added', { output_index: outputIndex, item })
    if (kind === 'message') {
      this._emit('response.content_part.added', {
        item_id: item.id, output_index: outputIndex, content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      })
    } else if (kind === 'reasoning') {
      this._emit('response.reasoning_summary_part.added', {
        item_id: item.id, output_index: outputIndex, summary_index: 0,
        part: { type: 'summary_text', text: '' },
      })
    }
    return record
  }
  ensureMessage(block) { return this._ensure(block, 'message') }
  ensureReasoning(block) { return this._ensure(block, 'reasoning') }
  ensureTool(block) { return this._ensure(block, 'function_call') }
  textDelta(block, text) {
    const record = this._ensure(block, 'message')
    record.text += text
    this._emit('response.output_text.delta', {
      item_id: record.item.id, output_index: record.outputIndex, content_index: 0, delta: text, logprobs: [],
    })
  }
  reasoningDelta(block, text) {
    const record = this._ensure(block, 'reasoning')
    record.text += text
    this._emit('response.reasoning_summary_text.delta', {
      item_id: record.item.id, output_index: record.outputIndex, summary_index: 0, delta: text,
    })
  }
  toolDelta(block, fragment) {
    const record = this._ensure(block, 'function_call')
    if (!record.item.call_id && block && block.id) record.item.call_id = String(block.id)
    if (block && block.name && record.item.name === 'tool') record.item.name = String(block.name)
    if (fragment) {
      record.args += fragment
      record.item.arguments = record.args
      this._emit('response.function_call_arguments.delta', {
        item_id: record.item.id, output_index: record.outputIndex, delta: fragment,
      })
    }
  }
  _finishRecord(record) {
    if (record.done) return
    record.done = true
    const item = record.item
    if (record.kind === 'message') {
      this._emit('response.output_text.done', {
        item_id: item.id, output_index: record.outputIndex, content_index: 0, text: record.text, logprobs: [],
      })
      const part = { type: 'output_text', text: record.text, annotations: [] }
      this._emit('response.content_part.done', { item_id: item.id, output_index: record.outputIndex, content_index: 0, part })
      item.status = 'completed'
      item.content = [part]
    } else if (record.kind === 'reasoning') {
      this._emit('response.reasoning_summary_text.done', {
        item_id: item.id, output_index: record.outputIndex, summary_index: 0, text: record.text,
      })
      const part = { type: 'summary_text', text: record.text }
      this._emit('response.reasoning_summary_part.done', { item_id: item.id, output_index: record.outputIndex, summary_index: 0, part })
      item.status = 'completed'
      item.summary = [part]
    } else {
      item.status = 'completed'
      item.arguments = record.args || item.arguments || ''
      this._emit('response.function_call_arguments.done', {
        item_id: item.id, output_index: record.outputIndex, name: item.name, arguments: item.arguments,
      })
    }
    this._emit('response.output_item.done', { output_index: record.outputIndex, item })
  }
  finish({ usage, text = '', status = 'completed' } = {}) {
    for (const record of this.outputs) this._finishRecord(record)
    const output = this.outputs.map((record) => record.item)
    const response = {
      ...this._base(status),
      output,
      output_text: text,
      usage: responsesUsage({ ...usage, input: usage && usage.input, output: usage && usage.output }),
    }
    this._emit('response.completed', { response })
  }
  fail(error) {
    for (const record of this.outputs) {
      if (record.done) continue
      record.done = true
      record.item.status = 'incomplete'
      this._emit('response.output_item.done', { output_index: record.outputIndex, item: record.item })
    }
    const response = {
      ...this._base('failed'),
      output: this.outputs.map((record) => record.item),
      error: { code: String(error && error.code || 'UPSTREAM_ERROR'), message: String(error && error.message || 'upstream failed') },
    }
    this._emit('response.failed', { response })
  }
}
