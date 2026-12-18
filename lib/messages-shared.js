/**
 * Shared message primitives: text/tool-content flattening and the call-id /
 * system-prefix normalisers used by both the OpenAI adapters and the
 * provider-specific payload builders.
 *
 * Split out of messages.js when it crossed the 600-line guideline (audit 2026-11-29).
 */
import { createHash } from 'node:crypto'


export function flattenText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  // Reasoning is provider-internal. Replaying it as assistant text leaks hidden
  // chain-of-thought into the next turn and changes the visible conversation.
  return content
    .filter((block) => block && block.type === 'text')
    .map((block) => block.text || '')
    .join('')
}

export function toolResults(content) {
  if (!Array.isArray(content)) return []
  return content.filter((b) => b && (b.type === 'tool-result' || b.type === 'tool_result' || b.type === 'function_call_output'))
}

export function toolCalls(content) {
  if (!Array.isArray(content)) return []
  return content.filter((b) => b && (b.type === 'tool-call' || b.type === 'tool_use' || b.type === 'function_call'))
}


export function normalizeCodexCallId(id) {
  const str = String(id || "");
  if (!str || str.length <= 64) return str;
  const hash = createHash("sha256").update(str).digest("hex").slice(0, 16);
  return str.slice(0, 47) + "_" + hash;
}

export function normalizeSystemPrefix(parts) {
  if (!Array.isArray(parts)) return ""
  return parts
    .map((p) => {
      if (!p) return ""
      const s = typeof p === "string" ? p : (p.text || String(p))
      return s.replace(/\r\n/g, "\n").trim()
    })
    .filter(Boolean)
    .join("\n\n")
}


export function reconcileResponsesInput(items) {
  const result = []
  const callsSeen = new Set()
  const outputsSeen = new Set()

  for (const it of items) {
    if (it && it.type === 'function_call_output' && it.call_id) {
      outputsSeen.add(it.call_id)
    }
  }

  const pendingCalls = []
  for (const it of items) {
    if (!it) continue
    if (it.type === 'function_call') {
      if (it.call_id) {
        callsSeen.add(it.call_id)
        if (!outputsSeen.has(it.call_id)) {
          pendingCalls.push(it.call_id)
        }
      }
      result.push(it)
      continue
    }
    if (it.type === 'function_call_output') {
      // Drop orphan output if no matching preceding call
      if (it.call_id && callsSeen.has(it.call_id)) {
        result.push(it)
      }
      continue
    }
    // Flush synthetic outputs for any calls that did not get output before user/assistant turn
    while (pendingCalls.length) {
      const orphanId = pendingCalls.shift()
      result.push({
        type: 'function_call_output',
        call_id: orphanId,
        output: '{"status":"interrupted"}',
      })
    }
    result.push(it)
  }

  while (pendingCalls.length) {
    const orphanId = pendingCalls.shift()
    result.push({
      type: 'function_call_output',
      call_id: orphanId,
      output: '{"status":"interrupted"}',
    })
  }

  if (!result.length) {
    result.push({ role: 'user', content: [{ type: 'input_text', text: '' }] })
  }
  return result
}
