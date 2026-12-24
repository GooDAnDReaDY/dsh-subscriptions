/**
 * #1221: native AWS Kiro transport.
 *
 * Kiro/CodeWhisperer streams AWS EventStream binary frames, not SSE. This
 * module decodes the framing, translates the event types into DSH chunks, and
 * keeps the OpenAI-compatible path as a fallback for custom `chatUrl` setups.
 */

import { createHash, randomUUID } from 'node:crypto'
import { flattenText, toolCalls, toolResults } from './messages-shared.js'

// Only real AWS-shaped regions may reach a hostname. This blocks a credential
// blob from redirecting a bearer token with `serviceRegion: "evil.example/"`.
const AWS_REGION = /^[a-z]{2}(?:-[a-z]+)*-\d$/

export function isAwsRegion(value) {
  return AWS_REGION.test(String(value || ''))
}

function imageParts(content) {
  const out = []
  for (const part of Array.isArray(content) ? content : []) {
    if (!part) continue
    // #48: DSH hydrates `{ type: 'image', attachment }` into an Anthropic-shaped
    // base64 source before the request. Kiro accepts the bytes directly, so
    // preserve them instead of silently dropping the attachment.
    if (part.source && part.source.type === 'base64' && part.source.data) {
      const mime = String(part.source.media_type || part.source.mime_type || 'image/png')
      out.push({ format: mime.split('/')[1] || 'png', source: { bytes: String(part.source.data) } })
      continue
    }
    const rawUrl = part.image_url?.url || part.image_url || part.image
    if (!rawUrl) continue
    const match = String(rawUrl).match(/^data:([^;]+);base64,(.+)$/)
    if (!match) continue
    out.push({ format: match[1].split('/')[1] || 'png', source: { bytes: match[2] } })
  }
  return out
}

function parseArguments(value) {
  if (value && typeof value === 'object') return value
  try {
    const parsed = JSON.parse(String(value || '{}'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function toolSpecifications(tools) {
  if (!Array.isArray(tools)) return []
  const out = []
  for (const tool of tools) {
    const name = String((tool && (tool.name || tool.function?.name)) || '').trim()
    if (!name) continue
    const source = tool.function || tool
    const parameters = source.parameters || source.inputSchema?.json || { type: 'object', properties: {} }
    out.push({
      toolSpecification: {
        name,
        description: String(source.description || ''),
        inputSchema: { json: parameters },
      },
    })
  }
  return out
}

/** Kiro expects a UUID-shaped conversation id and uses it as a cache key. */
function conversationKey(seed) {
  if (!seed) return randomUUID()
  const value = String(seed)
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return value
  const hash = createHash('sha256').update(value).digest('hex')
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`
}

function toolResultPayload(rows) {
  return rows.map((row) => {
    const text = typeof row.content === 'string' ? row.content : flattenText(row.content)
    return {
      toolUseId: String(row.toolCallId || row.tool_call_id || row.toolUseId || row.tool_use_id || row.callId || row.call_id || ''),
      // Kiro rejects empty text blocks.
      content: [{ text: text || '(empty result)' }],
      status: row.isError || row.is_error ? 'error' : 'success',
    }
  })
}

/**
 * #47: DSH role:"tool" messages carry the id and failure flag on the message,
 * while the output itself is ordinary text content. Nested tool-result blocks
 * remain supported for OpenAI/Anthropic-shaped histories.
 */
function dshToolResultPayload(message) {
  const nested = toolResults(message.content)
  if (nested.length) {
    const fallbackId = message.toolCallId || message.tool_call_id || message.toolUseId || message.tool_use_id || message.callId || message.call_id
    return toolResultPayload(nested.map((row) => {
      const rowId = row.toolCallId || row.tool_call_id || row.toolUseId || row.tool_use_id || row.callId || row.call_id
      return { ...row, ...(fallbackId && !rowId ? { toolCallId: fallbackId } : {}) }
    }))
  }
  return toolResultPayload([{
    toolCallId: message.toolCallId || message.tool_call_id || message.toolUseId || message.tool_use_id || message.callId || message.call_id,
    content: message.content,
    isError: message.isError === true || message.is_error === true,
  }])
}

/**
 * @typedef {Object} KiroConversationOptions
 * @property {any[]} [messages]
 * @property {string} [model]
 * @property {any} [system]
 * @property {string} [conversationId]
 * @property {string} [profileArn]
 * @property {any[]} [tools]
 */

/**
 * Build the CodeWhisperer generateAssistantResponse payload from DSH messages.
 *
 * The API keeps the newest user turn in `currentMessage` and everything before
 * it in `history`; tool results belong to the user turn that follows the
 * assistant tool call. System instructions have no dedicated field, so they are
 * prepended to the first user message.
 * @param {KiroConversationOptions} [options]
 */
export function buildKiroConversation({
  messages = [], model, system = '', conversationId, profileArn = '', tools = [],
} = {}) {
  const turns = []
  let pendingToolResults = []
  let systemText = flattenText(system).trim()

  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message) continue
    const role = String(message.role || '')
    const text = flattenText(message.content)
    if (role === 'system' || role === 'developer') {
      if (text) systemText = systemText ? `${systemText}\n\n${text}` : text
      continue
    }
    if (role === 'assistant') {
      const calls = toolCalls(message.content)
      turns.push({
        assistantResponseMessage: {
          content: text || '(empty placeholder)',
          ...(calls.length ? { toolUses: calls.map((call) => ({
            toolUseId: String(call.id || ''),
            name: String(call.name || ''),
            input: parseArguments(call.arguments),
          })) } : {}),
        },
      })
      continue
    }
    if (role === 'tool' || role === 'function') {
      pendingToolResults.push(...dshToolResultPayload(message))
      continue
    }
    if (role !== 'user') continue
    const images = imageParts(message.content)
    turns.push({
      userInputMessage: {
        content: text || '(empty placeholder)',
        ...(images.length ? { images } : {}),
        ...(pendingToolResults.length ? { userInputMessageContext: { toolResults: pendingToolResults } } : {}),
      },
    })
    pendingToolResults = []
  }

  if (systemText && turns.length) {
    const firstUser = turns.find((turn) => turn.userInputMessage)
    if (firstUser) firstUser.userInputMessage.content = `${systemText}\n\n${firstUser.userInputMessage.content}`.trim()
  }

  let current = turns.at(-1)
  if (pendingToolResults.length) {
    if (current?.userInputMessage && !current.userInputMessage.userInputMessageContext?.toolResults) {
      current.userInputMessage.userInputMessageContext = { ...(current.userInputMessage.userInputMessageContext || {}), toolResults: pendingToolResults }
    } else {
      current = { userInputMessage: { content: '(empty placeholder)', userInputMessageContext: { toolResults: pendingToolResults } } }
      turns.push(current)
    }
    pendingToolResults = []
  }
  if (!current || !current.userInputMessage) {
    current = { userInputMessage: { content: systemText || 'Continue' } }
    turns.push(current)
  }

  const userInputMessage = current.userInputMessage
  userInputMessage.modelId = model
  userInputMessage.origin = 'AI_EDITOR'
  const specs = toolSpecifications(tools)
  if (specs.length) {
    userInputMessage.userInputMessageContext = {
      ...(userInputMessage.userInputMessageContext || {}),
      tools: specs,
    }
  }

  const history = turns.slice(0, -1)
  return {
    conversationState: {
      chatTriggerType: 'MANUAL',
      conversationId: conversationKey(conversationId),
      currentMessage: current,
      ...(history.length ? { history } : {}),
    },
    ...(profileArn ? { profileArn } : {}),
  }
}

export class KiroEventError extends Error {
  constructor(code, message, status = 502) {
    super(String(message || code || 'kiro stream error'))
    this.name = 'KiroEventError'
    this.code = String(code || 'KIRO_ERROR')
    this.status = status
  }
}

function readString(buffer, offset, length) {
  return buffer.subarray(offset, offset + length).toString('utf8')
}

function decodeHeaders(buffer) {
  const headers = {}
  let offset = 0
  while (offset < buffer.length) {
    const nameLength = buffer.readUInt8(offset)
    offset += 1
    const name = readString(buffer, offset, nameLength)
    offset += nameLength
    const type = buffer.readUInt8(offset)
    offset += 1
    if (type === 0 || type === 1) {
      headers[name] = type === 0
    } else if (type === 2) {
      headers[name] = buffer.readInt8(offset)
      offset += 1
    } else if (type === 3) {
      headers[name] = buffer.readInt16BE(offset)
      offset += 2
    } else if (type === 4) {
      headers[name] = buffer.readInt32BE(offset)
      offset += 4
    } else if (type === 5) {
      headers[name] = Number(buffer.readBigInt64BE(offset))
      offset += 8
    } else if (type === 6) {
      const length = buffer.readUInt16BE(offset)
      offset += 2
      headers[name] = buffer.subarray(offset, offset + length)
      offset += length
    } else if (type === 7) {
      const length = buffer.readUInt16BE(offset)
      offset += 2
      headers[name] = readString(buffer, offset, length)
      offset += length
    } else if (type === 8) {
      headers[name] = Number(buffer.readBigInt64BE(offset))
      offset += 8
    } else if (type === 9) {
      headers[name] = buffer.subarray(offset, offset + 16).toString('hex')
      offset += 16
    } else {
      break
    }
  }
  return headers
}

/**
 * Decode one complete AWS EventStream frame. Returns null when more bytes are
 * needed. The CRC values are not enforced here; the transport layer already
 * verifies TLS integrity and a CRC failure should not hide a usable message.
 * @param {Buffer} buffer
 */
export function decodeEventStreamFrame(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null
  const totalLength = buffer.readUInt32BE(0)
  if (!Number.isFinite(totalLength) || totalLength < 16 || buffer.length < totalLength) return null
  const headersLength = buffer.readUInt32BE(4)
  const headerStart = 12
  const headerEnd = headerStart + headersLength
  if (headerEnd + 4 > totalLength) return null
  const headers = decodeHeaders(buffer.subarray(headerStart, headerEnd))
  const payloadStart = headerEnd
  const payloadEnd = totalLength - 4
  const payloadText = readString(buffer, payloadStart, Math.max(0, payloadEnd - payloadStart))
  let payload = payloadText
  if (payloadText.trim().startsWith('{')) {
    try { payload = JSON.parse(payloadText) } catch { payload = payloadText }
  }
  return { totalLength, headers, payload }
}

export class KiroEventStreamParser {
  constructor() {
    this.buffer = Buffer.alloc(0)
  }

  push(chunk) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, bytes]) : bytes
    const frames = []
    while (this.buffer.length >= 12) {
      const totalLength = this.buffer.readUInt32BE(0)
      if (totalLength < 16) {
        this.buffer = Buffer.alloc(0)
        break
      }
      if (this.buffer.length < totalLength) break
      const frameBuffer = this.buffer.subarray(0, totalLength)
      this.buffer = this.buffer.subarray(totalLength)
      const frame = decodeEventStreamFrame(frameBuffer)
      if (frame) frames.push(frame)
    }
    return frames
  }
}

function eventKind(frame) {
  const headers = (frame && frame.headers) || {}
  return String(headers[':event-type'] || headers[':message-type'] || '').toLowerCase()
}

function isErrorFrame(frame) {
  const headers = (frame && frame.headers) || {}
  const messageType = String(headers[':message-type'] || '').toLowerCase()
  const eventType = String(headers[':event-type'] || '').toLowerCase()
  const exception = headers[':exception-type'] || headers[':error-code']
  const payload = frame && frame.payload
  return messageType === 'error' || messageType === 'exception' || eventType === 'error'
    || Boolean(exception) || Boolean(payload && typeof payload === 'object' && payload.error)
}

const RATE_LIMIT_CODES = /throttl|toomanyrequests|rate.?limit/i
const QUOTA_CODES = /quota|usage.?limit/i
const AUTH_CODES = /accessdenied|unauthor|invalid.?token|expired.?token|forbidden/i
const SERVER_CODES = /internalserver|serviceunavailable|timeout/i

/** Map AWS CodeWhisperer exceptions onto the pool's status contract. */
export function kiroErrorStatus(code) {
  const value = String(code || '')
  if (RATE_LIMIT_CODES.test(value)) return 429
  if (QUOTA_CODES.test(value)) return 402
  if (AUTH_CODES.test(value)) return 401
  if (SERVER_CODES.test(value)) return 500
  return 502
}

function errorFrameDetails(frame) {
  const headers = (frame && frame.headers) || {}
  const payload = frame && frame.payload
  const inner = payload && typeof payload === 'object'
    ? (payload.error && typeof payload.error === 'object' ? payload.error : payload)
    : {}
  const code = String(
    headers[':exception-type'] || headers[':error-code']
    || inner.code || inner.name || inner.exceptionType || 'KIRO_EVENT_ERROR',
  )
  const message = String(
    inner.message || inner.Message
    || (typeof payload === 'string' ? payload : '')
    || code,
  )
  return { code, message }
}

function payloadText(payload, keys) {
  if (!payload || typeof payload !== 'object') return ''
  for (const key of keys) {
    if (typeof payload[key] === 'string') return payload[key]
  }
  return ''
}

function usageFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return null
  const source = payload.usage || payload.tokenUsage || payload.metadata || payload
  const cacheRead = Number(source.cacheReadInputTokens ?? source.cacheReadTokens ?? source.cachedTokens ?? 0)
  const cacheWrite = Number(source.cacheWriteInputTokens ?? source.cacheWriteTokens ?? 0)
  const uncached = Number(source.uncachedInputTokens ?? source.inputTokens ?? source.promptTokens ?? source.input_tokens ?? 0)
  const input = source.inputTokens != null
    ? Number(source.inputTokens)
    : uncached + cacheRead + cacheWrite
  const output = Number(source.outputTokens ?? source.completionTokens ?? source.output_tokens ?? 0)
  if (![input, output, cacheRead, cacheWrite].some((value) => value > 0)) return null
  return {
    inputTokens: input,
    outputTokens: output,
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
    totalTokens: input + output,
  }
}

/**
 * Translate decoded Kiro frames into DSH stream chunks. Text, reasoning and
 * tool calls use disjoint monotonic indices, matching the SSE translators.
 */
export class KiroStreamTranslator {
  constructor() {
    this.nextIndex = 0
    this.textBlock = null
    this.reasoningBlock = null
    this.toolBlocks = new Map()
    this.finish = { kind: 'stop' }
    this.sawContent = false
    this.sawTerminal = false
  }

  push(frame) {
    const chunks = []
    if (!frame) return chunks
    if (isErrorFrame(frame)) {
      const { code, message } = errorFrameDetails(frame)
      throw new KiroEventError(code, message, kiroErrorStatus(code))
    }
    const kind = eventKind(frame)
    const payload = frame.payload
    if (kind.includes('reasoning')) {
      const text = payloadText(payload, ['text', 'content', 'reasoningText']) || payloadText(payload.reasoningContent, ['text'])
      if (text) {
        if (!this.reasoningBlock) {
          this.reasoningBlock = { index: this.nextIndex++ }
          this.textBlock = null
          chunks.push({ type: 'block-start', index: this.reasoningBlock.index, blockType: 'reasoning' })
        }
        this.sawContent = true
        chunks.push({ type: 'reasoning-delta', index: this.reasoningBlock.index, text })
      }
      return chunks
    }
    if (kind.includes('assistantresponse') || kind.includes('assistant_response') || kind === 'assistantresponseevent') {
      const text = payloadText(payload, ['content', 'text', 'delta'])
      if (text) {
        if (!this.textBlock) {
          this.textBlock = { index: this.nextIndex++ }
          this.reasoningBlock = null
          chunks.push({ type: 'block-start', index: this.textBlock.index, blockType: 'text' })
        }
        this.sawContent = true
        chunks.push({ type: 'text-delta', index: this.textBlock.index, text })
      }
      return chunks
    }
    if (kind.includes('tooluse') || kind.includes('tool_use')) {
      const tool = (payload && (payload.toolUse || payload.tool_use)) || payload || {}
      const id = String(tool.toolUseId || tool.tool_use_id || tool.id || '')
      const name = String(tool.name || tool.toolName || '')
      let input = tool.input ?? tool.arguments ?? tool.args ?? ''
      if (input && typeof input === 'object') input = JSON.stringify(input)
      if (id || name) {
        let block = this.toolBlocks.get(id || name)
        if (!block) {
          block = { index: this.nextIndex++, id: id || `kiro_call_${this.nextIndex}`, arguments: '', name }
          this.toolBlocks.set(id || name, block)
          this.textBlock = null
          this.reasoningBlock = null
          chunks.push({ type: 'block-start', index: block.index, blockType: 'tool-call' })
        }
        let delta = String(input || '')
        // Kiro can re-send the accumulated JSON instead of a suffix.
        if (delta && block.arguments && delta.startsWith(block.arguments)) {
          delta = delta.slice(block.arguments.length)
        }
        block.arguments += delta
        this.sawContent = true
        chunks.push({
          type: 'tool-call-delta',
          index: block.index,
          id: block.id,
          ...(name || block.name ? { name: name || block.name } : {}),
          argumentsDelta: delta,
        })
      }
      return chunks
    }
    if (kind.includes('metadata')) {
      const usage = usageFromPayload(payload)
      if (usage) chunks.push({ type: 'usage', usage })
      this.sawTerminal = true
      return chunks
    }
    if (kind.includes('messagestop') || kind.includes('message_stop') || kind.includes('completion')) {
      this.sawTerminal = true
    }
    return chunks
  }

  finishChunks() {
    if (!this.sawTerminal && !this.sawContent) {
      throw new KiroEventError('EMPTY_RESPONSE', 'Kiro returned metadata without text, reasoning or tool calls', 502)
    }
    if (!this.sawContent && this.sawTerminal) {
      throw new KiroEventError('EMPTY_RESPONSE', 'Kiro completed without text, reasoning or tool calls', 502)
    }
    if (this.toolBlocks.size > 0 && this.finish.kind === 'stop') this.finish = { kind: 'tool-calls' }
    return [{ type: 'finish', reason: this.finish }]
  }
}

/**
 * @param {AsyncIterable<Uint8Array>|ReadableStream<Uint8Array>} body
 * @returns {AsyncGenerator<any>}
 */
export async function* streamKiroEvents(body) {
  const parser = new KiroEventStreamParser()
  const translator = new KiroStreamTranslator()
  const stream = /** @type {ReadableStream<Uint8Array>} */ (body)
  const iterable = body && typeof body[Symbol.asyncIterator] === 'function'
    ? body
    : (async function* () {
      const reader = stream.getReader()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) yield value
      }
    })()
  for await (const chunk of iterable) {
    for (const frame of parser.push(chunk)) {
      yield* translator.push(frame)
    }
  }
  if (parser.buffer.length) {
    throw new KiroEventError('INCOMPLETE', 'Kiro stream ended in the middle of an EventStream frame', 502)
  }
  yield* translator.finishChunks()
}

const MODEL_ALIASES = {
  contextWindow: ['maxInputTokens', 'contextWindow', 'inputTokenLimit'],
  maxOutputTokens: ['maxOutputTokens', 'outputTokenLimit'],
}

function firstNumber(object, keys) {
  for (const key of keys) {
    const value = Number(object && object[key])
    if (Number.isFinite(value) && value > 0) return value
  }
  return null
}

/** Kiro nests model limits under tokenLimits and the effort enum in a schema. */
function findEffortEnum(node, seen = new Set()) {
  if (!node || typeof node !== 'object' || seen.has(node)) return null
  seen.add(node)
  const effort = node.effort
  if (effort && typeof effort === 'object' && Array.isArray(effort.enum) && effort.enum.length) {
    return { levels: effort.enum.map(String), defaultLevel: effort.default }
  }
  for (const value of Object.values(node)) {
    const found = findEffortEnum(value, seen)
    if (found) return found
  }
  return null
}

/** Parse List-Available-Models without assuming a single casing. */
export function parseKiroModels(payload) {
  const list = Array.isArray(payload) ? payload
    : (Array.isArray(payload && payload.models) ? payload.models
      : (Array.isArray(payload && payload.availableModels) ? payload.availableModels : []))
  return list.map((row) => {
    const id = String((row && (row.modelId || row.id || row.modelName)) || '').trim()
    if (!id) return null
    const limits = row && row.tokenLimits && typeof row.tokenLimits === 'object' ? row.tokenLimits : {}
    const contextWindow = firstNumber(limits, MODEL_ALIASES.contextWindow)
      || firstNumber(row, MODEL_ALIASES.contextWindow)
    const maxOutputTokens = firstNumber(limits, MODEL_ALIASES.maxOutputTokens)
      || firstNumber(row, MODEL_ALIASES.maxOutputTokens)
    const supportsImages = row && (row.supportsImages === true || row.imageInput === true || row.inputModalities?.includes?.('image'))
    const effort = findEffortEnum(row && row.additionalModelRequestFieldsSchema)
    return {
      id,
      name: String((row && (row.modelName || row.name || row.displayName)) || id),
      ...(contextWindow ? { contextWindow } : {}),
      ...(maxOutputTokens ? { maxOutputTokens } : {}),
      ...(supportsImages ? { inputModalities: ['text', 'image'] } : {}),
      ...(effort ? { reasoning: { efforts: effort.levels.map((level) => ({ id: level, name: level })) } } : {}),
    }
  }).filter(Boolean)
}

function firstFiniteNumber(...values) {
  for (const value of values) {
    if (value == null || value === '') continue
    const number = Number(value)
    if (Number.isFinite(number)) return number
  }
  return null
}

/** Parse Get-Usage-Limits into the plugin's usage snapshot shape. */
export function parseKiroUsage(payload) {
  if (!payload || typeof payload !== 'object') return null
  const rows = Array.isArray(payload.usageBreakdownList) ? payload.usageBreakdownList : []
  let used = 0
  let cap = 0
  let hasUsed = false
  let hasCap = false
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    // #49: AWS variants expose currentUsage/usageLimit, sometimes with
    // precision-suffixed twins. Pick one value per row so a response carrying
    // both forms is not counted twice; precision feeds the math, not display.
    const rowUsed = firstFiniteNumber(row.currentUsageWithPrecision, row.currentUsage, row.usage)
    const rowCap = firstFiniteNumber(row.usageLimitWithPrecision, row.usageLimit, row.limit)
    if (rowUsed != null) { used += rowUsed; hasUsed = true }
    if (rowCap != null) { cap += rowCap; hasCap = true }
  }
  const free = payload.freeTrialInfo || {}
  if (!hasUsed) {
    const fallback = firstFiniteNumber(
      free.currentUsageWithPrecision, free.currentUsage, free.usage,
      payload.currentUsageWithPrecision, payload.currentUsage, payload.usage,
    )
    if (fallback != null) { used = fallback; hasUsed = true }
  }
  if (!hasCap) {
    const fallback = firstFiniteNumber(
      free.usageLimitWithPrecision, free.usageLimit, free.limit,
      payload.usageLimitWithPrecision, payload.usageLimit, payload.limit,
    )
    if (fallback != null) { cap = fallback; hasCap = true }
  }
  if (!hasUsed && !hasCap && payload.overageCapability == null) return null
  const usedPercent = cap > 0 ? Math.min(100, Math.round((used / cap) * 100)) : 0
  const reset = payload.nextDateReset || payload.resetAt || payload.nextResetAt
  return {
    usedPercent,
    remainingPercent: Math.max(0, 100 - usedPercent),
    ...(reset ? { resetAt: Number.isFinite(Number(reset)) ? Number(reset) * (Number(reset) < 1e11 ? 1000 : 1) : Date.parse(reset) || null } : {}),
    plan: payload.plan || payload.subscriptionType || '',
    creditsAvailable: payload.overageCapability === true || payload.overageCapability === 'ENABLED',
  }
}

/** Kiro social (Google/GitHub) refresh; enterprise tokens use OIDC instead. */
export async function refreshKiroSocial({ region, refreshToken }, fetchImpl = fetch) {
  const host = String(region || 'us-east-1')
  if (!isAwsRegion(host)) throw new KiroEventError('KIRO_REGION', 'Invalid AWS region for Kiro refresh', 400)
  const res = await fetchImpl(`https://prod.${host}.auth.desktop.kiro.dev/refreshToken`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ refreshToken }),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new KiroEventError('KIRO_REFRESH', text || `Kiro refresh HTTP ${res.status}`, res.status)
  }
  const json = await res.json()
  const expiresIn = Number(json.expiresIn) || 0
  return {
    accessToken: String(json.accessToken || ''),
    refreshToken: String(json.refreshToken || refreshToken || ''),
    expiresAt: expiresIn > 0 ? Date.now() + expiresIn * 1000 : 0,
    tokenType: json.tokenType || 'Bearer',
  }
}

/** AWS SSO OIDC refresh. */
export async function refreshKiroOidc({ oidcRegion, clientId, clientSecret, refreshToken }, fetchImpl = fetch) {
  const region = String(oidcRegion || 'us-east-1')
  if (!isAwsRegion(region)) throw new KiroEventError('KIRO_REGION', 'Invalid AWS region for Kiro OIDC refresh', 400)
  const res = await fetchImpl(`https://oidc.${region}.amazonaws.com/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      clientId,
      clientSecret,
      grantType: 'refresh_token',
      refreshToken,
    }),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new KiroEventError('KIRO_OIDC_REFRESH', text || `OIDC refresh HTTP ${res.status}`, res.status)
  }
  const json = await res.json()
  const expiresIn = Number(json.expiresIn) || 0
  return {
    accessToken: String(json.accessToken || ''),
    refreshToken: String(json.refreshToken || refreshToken || ''),
    expiresAt: expiresIn > 0 ? Date.now() + expiresIn * 1000 : 0,
    tokenType: json.tokenType || 'Bearer',
  }
}
