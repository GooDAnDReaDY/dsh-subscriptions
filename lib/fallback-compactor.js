/**
 * #1266: deterministic context compaction for cross-vendor fallback.
 *
 * When a large-context primary account fails and the cascade lands on a model
 * with a smaller window, replaying the original history produces a vendor 400.
 * This module shrinks a COPY of the history without calling an LLM. It keeps
 * the system prompt, tool definitions, the first user goal and the newest
 * turns, and it never leaves an orphaned tool call/result pair behind.
 */

const DEFAULT_OPTIONS = {
  enabled: false,
  keepRecentTurns: 6,
  maxToolResultChars: 1500,
  dropOldMedia: true,
  safetyMarginPct: 10,
}

const TRUNCATION_MARKER = (chars) => `\n...[truncated ${chars} chars during fallback compaction]...\n`

export function normalizeCompactionOptions(value = {}) {
  const input = value && typeof value === 'object' ? value : {}
  return {
    enabled: input.enabled === true,
    keepRecentTurns: Math.max(1, Math.floor(Number(input.keepRecentTurns) || DEFAULT_OPTIONS.keepRecentTurns)),
    maxToolResultChars: Math.max(80, Math.floor(Number(input.maxToolResultChars) || DEFAULT_OPTIONS.maxToolResultChars)),
    dropOldMedia: input.dropOldMedia !== false,
    safetyMarginPct: Math.min(50, Math.max(0, Number(input.safetyMarginPct) || 0)),
  }
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && (block.type === 'text' || block.type === 'input_text'))
    .map((block) => String(block.text || ''))
    .join('')
}

function blockTokens(block) {
  if (!block || typeof block !== 'object') return 1
  if (block.type === 'image' || block.type === 'image_url' || block.inlineData) return 1000
  if (block.type === 'tool-call' || block.type === 'tool_use' || block.type === 'function_call') {
    const args = block.arguments ?? block.input ?? block.function?.arguments ?? ''
    return Math.ceil(String(typeof args === 'string' ? args : JSON.stringify(args) || '').length / 4) + 8
  }
  if (block.type === 'tool-result' || block.type === 'tool_result' || block.type === 'function_call_output') {
    return estimateTokens(block.content ?? block.output ?? '')
  }
  return Math.ceil(String(block.text || '').length / 4) + 1
}

/** Cheap deterministic estimate; the vendor still enforces the real tokenizer. */
export function estimateTokens(value) {
  if (value == null) return 0
  if (typeof value === 'string') return Math.ceil(value.length / 4)
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + blockTokens(item), 0)
  if (typeof value === 'object') {
    if (Array.isArray(value.content)) return blockTokens(value) + 4
    return Math.ceil(JSON.stringify(value).length / 4)
  }
  return 1
}

export function estimateRequestTokens(messages, tools = []) {
  const messageTokens = (Array.isArray(messages) ? messages : []).reduce((sum, message) => {
    if (!message) return sum
    const content = message.content
    const body = typeof content === 'string' ? Math.ceil(content.length / 4) : estimateTokens(content)
    const extra = message.toolCallId || message.tool_call_id || message.name ? 6 : 0
    return sum + body + 4 + extra
  }, 0)
  const toolTokens = (Array.isArray(tools) ? tools : []).reduce((sum, tool) => (
    sum + Math.ceil(String(JSON.stringify(tool) || '').length / 4) + 8
  ), 0)
  return messageTokens + toolTokens + 8
}

function cloneMessages(messages) {
  return (Array.isArray(messages) ? messages : []).map((message) => {
    if (!message || typeof message !== 'object') return message
    return {
      ...message,
      ...(Array.isArray(message.content)
        ? { content: message.content.map((block) => (block && typeof block === 'object' ? { ...block } : block)) }
        : {}),
    }
  })
}

function roleOf(message) {
  return String(message && message.role || '')
}

function isSystem(message) {
  const role = roleOf(message)
  return role === 'system' || role === 'developer'
}

function isToolMessage(message) {
  const role = roleOf(message)
  return role === 'tool' || role === 'function'
}

function isToolBlock(block) {
  return block && (block.type === 'tool-result' || block.type === 'tool_result' || block.type === 'function_call_output')
}

function isToolCallBlock(block) {
  return block && (block.type === 'tool-call' || block.type === 'tool_use' || block.type === 'function_call')
}

function idOf(value) {
  return String(value && (
    value.toolCallId || value.tool_call_id || value.toolUseId || value.tool_use_id ||
    value.callId || value.call_id || value.id || ''
  ) || '')
}

function splitMessages(messages) {
  const system = []
  const rest = []
  for (const message of messages) {
    if (isSystem(message)) system.push(message)
    else rest.push(message)
  }
  return { system, rest }
}

/** One group is one user turn and everything that follows it until the next user turn. */
function groupTurns(messages) {
  const groups = []
  let current = []
  for (const message of messages) {
    if (roleOf(message) === 'user' && current.length) {
      groups.push(current)
      current = []
    }
    current.push(message)
  }
  if (current.length) groups.push(current)
  return groups
}

function truncateText(text, maxChars) {
  const value = String(text || '')
  if (value.length <= maxChars) return { text: value, truncated: 0 }
  const head = Math.ceil(maxChars / 2)
  const tail = Math.floor(maxChars / 2)
  const removed = value.length - head - tail
  return { text: value.slice(0, head) + TRUNCATION_MARKER(removed) + value.slice(-tail), truncated: removed }
}

function truncateToolContent(content, maxChars) {
  let truncated = 0
  if (typeof content === 'string') {
    const result = truncateText(content, maxChars)
    return { content: result.text, truncated: result.truncated }
  }
  if (!Array.isArray(content)) return { content, truncated }
  const next = content.map((block) => {
    if (!block || typeof block !== 'object') return block
    if (block.type === 'text' || block.type === 'input_text') {
      const result = truncateText(block.text, maxChars)
      truncated += result.truncated
      return { ...block, text: result.text }
    }
    if (isToolBlock(block)) {
      const nested = truncateToolContent(block.content ?? block.output, maxChars)
      truncated += nested.truncated
      return { ...block, ...(block.content !== undefined ? { content: nested.content } : { output: nested.content }) }
    }
    if (block.type === 'image' || block.type === 'image_url' || block.inlineData) {
      truncated += 1
      return { type: 'text', text: '[old tool image removed during fallback compaction]' }
    }
    return block
  })
  return { content: next, truncated }
}

function truncateOldToolResults(messages, recentGroups, maxChars) {
  let truncated = 0
  for (let index = 0; index < messages.length; index += 1) {
    if (recentGroups.has(index)) continue
    const message = messages[index]
    if (isToolMessage(message)) {
      const result = truncateToolContent(message.content, maxChars)
      message.content = result.content
      truncated += result.truncated
      continue
    }
    if (!Array.isArray(message.content)) continue
    const next = message.content.map((block) => {
      if (!isToolBlock(block)) return block
      const result = truncateToolContent(block.content ?? block.output, maxChars)
      truncated += result.truncated
      return { ...block, ...(block.content !== undefined ? { content: result.content } : { output: result.content }) }
    })
    message.content = next
  }
  return truncated
}

function dropOldMedia(messages, keepGroups) {
  for (let index = 0; index < messages.length; index += 1) {
    if (keepGroups.has(index) || !Array.isArray(messages[index].content)) continue
    const content = []
    for (const block of messages[index].content) {
      if (block && (block.type === 'image' || block.type === 'image_url' || block.inlineData)) {
        content.push({ type: 'text', text: '[old image removed during fallback compaction]' })
      } else if (block && isToolBlock(block) && Array.isArray(block.content)) {
        content.push({
          ...block,
          content: block.content.map((inner) => (
            inner && (inner.type === 'image' || inner.type === 'image_url' || inner.inlineData)
              ? { type: 'text', text: '[old tool image removed during fallback compaction]' }
              : inner
          )),
        })
      } else {
        content.push(block)
      }
    }
    messages[index].content = content
  }
}

function collectToolIds(messages) {
  const calls = new Set()
  const results = new Set()
  for (const message of messages) {
    if (Array.isArray(message && message.content)) {
      for (const block of message.content) {
        if (isToolCallBlock(block)) {
          const id = idOf(block)
          if (id) calls.add(id)
        }
        if (isToolBlock(block)) {
          const id = idOf(block)
          if (id) results.add(id)
        }
      }
    }
    if (isToolMessage(message)) {
      const id = idOf(message)
      if (id) results.add(id)
    }
  }
  return { calls, results }
}

function cleanupOrphans(messages) {
  const { calls, results } = collectToolIds(messages)
  const out = []
  for (const message of messages) {
    if (isToolMessage(message)) {
      const id = idOf(message)
      if (id && !calls.has(id)) continue
      out.push(message)
      continue
    }
    if (!Array.isArray(message.content)) {
      out.push(message)
      continue
    }
    const content = message.content.filter((block) => {
      if (isToolCallBlock(block)) {
        const id = idOf(block)
        return !id || results.has(id)
      }
      if (isToolBlock(block)) {
        const id = idOf(block)
        return !id || calls.has(id)
      }
      return true
    })
    if (!content.length) continue
    const copy = { ...message, content }
    if (roleOf(copy) === 'assistant' && !contentText(content).trim() && !content.some(isToolCallBlock)) continue
    out.push(copy)
  }
  return out
}

export function compactForFallback({
  messages = [],
  tools = [],
  targetMaxInputTokens,
  reserveOutputTokens = 0,
  options = {},
} = {}) {
  const cfg = normalizeCompactionOptions(options)
  const source = Array.isArray(messages) ? messages : []
  const originalTokens = estimateRequestTokens(source, tools)
  const rawLimit = Number(targetMaxInputTokens)
  if (!Number.isFinite(rawLimit) || rawLimit <= 0) {
    return { compactedMessages: source, originalTokens, compactedTokens: originalTokens, droppedTurns: 0, truncatedToolResults: 0, applied: false, fits: false }
  }
  const margin = rawLimit * (cfg.safetyMarginPct / 100)
  const budget = Math.max(1, Math.floor(rawLimit - margin - Math.max(0, Number(reserveOutputTokens) || 0)))
  if (originalTokens <= budget) {
    return { compactedMessages: source, originalTokens, compactedTokens: originalTokens, droppedTurns: 0, truncatedToolResults: 0, applied: false, fits: true }
  }

  const working = cloneMessages(source)
  const { system, rest } = splitMessages(working)
  const groups = groupTurns(rest)
  const userGroupIndexes = []
  groups.forEach((group, index) => {
    if (group.some((message) => roleOf(message) === 'user')) userGroupIndexes.push(index)
  })
  const keepGroups = new Set()
  const recentGroups = new Set()
  if (groups.length) keepGroups.add(0)
  if (userGroupIndexes.length) keepGroups.add(userGroupIndexes[0])
  for (const index of userGroupIndexes.slice(-cfg.keepRecentTurns)) {
    keepGroups.add(index)
    recentGroups.add(index)
  }
  if (!userGroupIndexes.length) {
    for (let index = Math.max(0, groups.length - cfg.keepRecentTurns); index < groups.length; index += 1) {
      keepGroups.add(index)
      recentGroups.add(index)
    }
  }

  // Map original message positions to group indexes for the two in-place stages.
  // The first user goal is preserved, but its old tool output/media may still be
  // trimmed: only the newest turns are treated as "recent" here.
  const groupByPosition = new Map()
  let position = 0
  groups.forEach((group, index) => {
    for (const _message of group) {
      groupByPosition.set(position, index)
      position += 1
    }
  })
  const recentPositions = new Set()
  for (const [pos, groupIndex] of groupByPosition.entries()) {
    if (recentGroups.has(groupIndex)) recentPositions.add(pos)
  }

  const truncatedToolResults = truncateOldToolResults(rest, recentPositions, cfg.maxToolResultChars)
  if (cfg.dropOldMedia) dropOldMedia(rest, recentPositions)

  let droppedTurns = 0
  let selected = []
  for (let index = 0; index < groups.length; index += 1) {
    if (keepGroups.has(index)) selected.push(...groups[index])
    else droppedTurns += 1
  }
  if (!selected.length) selected = groups.at(-1) || []
  const compactedMessages = cleanupOrphans([...system, ...selected])
  const compactedTokens = estimateRequestTokens(compactedMessages, tools)
  return {
    compactedMessages,
    originalTokens,
    compactedTokens,
    droppedTurns,
    truncatedToolResults,
    applied: true,
    fits: compactedTokens <= budget,
  }
}

const stats = {
  compactedRequests: 0,
  droppedTurns: 0,
  truncatedToolResults: 0,
  savedTokens: 0,
  unfits: 0,
}

export function recordFallbackCompaction(result) {
  if (!result || result.applied !== true) return
  stats.compactedRequests += 1
  stats.droppedTurns += Number(result.droppedTurns) || 0
  stats.truncatedToolResults += Number(result.truncatedToolResults) || 0
  stats.savedTokens += Math.max(0, Number(result.originalTokens) - Number(result.compactedTokens) || 0)
  if (result.fits === false) stats.unfits += 1
}

export function getFallbackCompactionStats() {
  return { ...stats }
}

export function resetFallbackCompactionStats() {
  for (const key of Object.keys(stats)) stats[key] = 0
}
