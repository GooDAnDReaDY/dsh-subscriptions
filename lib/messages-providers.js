/**
 * Provider-specific payload builders (Codex Responses, Anthropic Messages,
 * Google Gemini contents).
 * Split out of messages.js when it crossed the 600-line guideline (audit 2026-11-29).
 */
import { extractImages, toAnthropicImage, toGeminiImage, toCodexImage } from './images.js'
import { geminiFunctionDeclarations } from './gemini-schema.js'
import { normalizeTools } from './tools-normalizer.js'
import { toolCallId as callIdOf } from './compat.js'
import { flattenText, toolResults, toolCalls, normalizeCodexCallId, normalizeSystemPrefix, reconcileResponsesInput } from './messages-shared.js'
import { openaiTools } from './messages-openai.js'

/**
 * #1149: a Codex tool result may carry images. Responses accepts rich output
 * (`[{type:'input_text'}, {type:'input_image'}]`); flattening the block to text
 * left the model with file metadata only and it answered that it could not see
 * the picture. Text-only output keeps its old string shape, so existing callers
 * and recorded payloads are untouched.
 */
function codexToolOutput(content, text) {
  if (!Array.isArray(content)) return text
  /** @type {{ type: string, text?: string, image_url?: string }[]} */
  const parts = [{ type: 'input_text', text: text || '' }]
  for (const img of extractImages(content)) {
    const block = toCodexImage(img)
    if (block) parts.push(block)
  }
  return parts.length > 1 ? parts : text
}

export function codexResponsesBody(options, fallbackInstructions, vendorCfg) {
  const systemParts = []
  if (options.system) systemParts.push(options.system)
  const rawInput = []
  let pendingRole = null
  let pendingContent = []
  function flush() {
    if (!pendingRole) return
    const type = pendingRole === 'assistant' ? 'output_text' : 'input_text'
    rawInput.push({
      role: pendingRole,
      content: pendingContent.length ? pendingContent : [{ type, text: '' }],
    })
    pendingRole = null
    pendingContent = []
  }
  function addText(role, text) {
    const type = role === 'assistant' ? 'output_text' : 'input_text'
    if (pendingRole && pendingRole !== role) flush()
    pendingRole = role
    if (text) pendingContent.push({ type, text })
  }
  for (const message of options.messages || []) {
    if (message.role === 'system') {
      systemParts.push(flattenText(message.content))
      continue
    }
    if (message.role === 'assistant') {
      const text = flattenText(message.content)
      if (text) addText('assistant', text)
      const calls = [
        ...toolCalls(message.content),
        ...((message.tool_calls || message.toolCalls || []).map((c) => ({
          id: callIdOf(c),
          name: c.name || (c.function && c.function.name),
          arguments: typeof c.arguments === 'string' ? c.arguments : (c.function && c.function.arguments) || c.arguments || '{}',
        }))),
      ]
      for (const call of calls) {
        if (!call.id) continue
        flush()
        rawInput.push({
          type: 'function_call',
          call_id: normalizeCodexCallId(call.id),
          name: call.name,
          arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments || {}),
        })
      }
      continue
    }
    if (message.role === 'tool') {
      flush()
      const callId = callIdOf(message)
      const outText = typeof message.content === 'string'
        ? message.content
        : (flattenText(message.content) || JSON.stringify(message.content || ''))
      if (callId) {
        rawInput.push({
          type: 'function_call_output',
          call_id: normalizeCodexCallId(callId),
          output: codexToolOutput(message.content, outText),
        })
      }
      continue
    }
    const results = toolResults(message.content)
    const text = flattenText(message.content)
    if (text) addText('user', text)
    const images = extractImages(message.content)
    for (const img of images) {
      const blk = toCodexImage(img)
      if (blk) {
        if (pendingRole && pendingRole !== 'user') flush()
        pendingRole = 'user'
        pendingContent.push(blk)
      }
    }
    for (const result of results) {
      flush()
      const callId = callIdOf(result)
      const outText = typeof result.content === 'string'
        ? result.content
        : (flattenText(result.content) || (result.output != null ? (typeof result.output === 'string' ? result.output : JSON.stringify(result.output)) : ''))
      if (callId) {
        const imageSource = Array.isArray(result.content)
          ? result.content
          : (Array.isArray(result.output) ? result.output : null)
        rawInput.push({
          type: 'function_call_output',
          call_id: normalizeCodexCallId(callId),
          output: codexToolOutput(imageSource, outText),
        })
      }
    }
  }
  flush()
  const input = reconcileResponsesInput(rawInput)
  const tools = openaiTools(options)
  const responsesTools = tools && tools.map((tool) => ({
    type: 'function',
    name: tool.function.name,
    description: tool.function.description,
    parameters: tool.function.parameters,
    // #1123: this is the path the bug was reported on. Some Responses endpoints
    // read an omitted `strict` as strict mode, where every schema property
    // becomes required and a tool cannot express an optional parameter at all.
    // Sending `false` states the documented default instead of leaving it to be
    // guessed. Tool schemas are never rewritten — only the flag is added.
    strict: tool.function.strict === true,
  }))
  const instructions = normalizeSystemPrefix(systemParts) || (fallbackInstructions ? fallbackInstructions.replace(/\r\n/g, "\n").trim() : undefined)
  return {
    model: options.model,
    stream: true,
    store: false,
    instructions,
    input,
    ...(responsesTools && responsesTools.length ? { tools: responsesTools } : {}),
    // #93, #505: reasoning effort chosen flows to the protocol only when supported and not 'off'
    ...((() => {
      const eff = options && String(options.reasoningEffort || '').toLowerCase().trim()
      if (eff && eff !== 'off' && /^(low|medium|high)$/.test(eff)) {
        return { reasoning: { effort: eff } }
      }
      return {}
    })()),
    // #93: verbosity comes from the codexVerbosity setting (low/medium/high).
    ...(vendorCfg && /^(low|medium|high)$/.test(String(vendorCfg.verbosity || ''))
      ? { text: { verbosity: String(vendorCfg.verbosity) } } : {}),
    // #92: Fast Mode = 1.5x speed billing tier on the Codex backend.
    ...((vendorCfg && vendorCfg.fastMode) || options.service_tier === 'priority' ? { service_tier: 'priority' } : {}),
    ...(options.maxTokens != null ? { max_output_tokens: options.maxTokens } : {}),
    ...(options.temperature != null ? { temperature: options.temperature } : {}),
  }
}

export function anthropicPayload(options, extraSystem) {
  const systemParts = []
  if (extraSystem) systemParts.push(extraSystem)
  if (options.system) systemParts.push(options.system)
  const messages = []
  for (const message of options.messages || []) {
    if (message.role === "system") {
      systemParts.push(flattenText(message.content))
      continue
    }
    if (message.role === "assistant") {
      const blocks = []
      const text = flattenText(message.content)
      if (text) blocks.push({ type: "text", text })
      const calls = [
        ...toolCalls(message.content),
        ...((message.tool_calls || message.toolCalls || []).map((c) => ({
          id: callIdOf(c),
          name: c.name || (c.function && c.function.name),
          arguments: c.arguments || (c.function && c.function.arguments) || "{}",
        }))),
      ]
      for (const call of calls) {
        if (!call.id) continue
        blocks.push({
          type: "tool_use",
          id: call.id,
          name: call.name,
          input: safeJson(call.arguments),
        })
      }
      messages.push({ role: "assistant", content: blocks.length ? blocks : [{ type: "text", text: " " }] })
      continue
    }
    if (message.role === "tool") {
      const toolUseId = callIdOf(message)
      const images = extractImages(message.content)
      let content = typeof message.content === "string"
        ? message.content
        : (flattenText(message.content) || JSON.stringify(message.content || ""))
      if (images.length) {
        const blocks = []
        if (content) blocks.push({ type: "text", text: content })
        for (const img of images) {
          const blk = toAnthropicImage(img)
          if (blk) blocks.push(blk)
        }
        if (blocks.length) content = blocks
      }
      messages.push({
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: toolUseId,
          content: content || "",
        }],
      })
      continue
    }
    const blocks = []
    const text = flattenText(message.content)
    if (text) blocks.push({ type: "text", text })
    const images = extractImages(message.content)
    for (const img of images) {
      const blk = toAnthropicImage(img)
      if (blk) blocks.push(blk)
    }
    for (const result of toolResults(message.content)) {
      const toolUseId = callIdOf(result)
      const content = typeof result.content === "string"
        ? result.content
        : (flattenText(result.content) || (result.output != null ? (typeof result.output === "string" ? result.output : JSON.stringify(result.output)) : ""))
      blocks.push({
        type: "tool_result",
        tool_use_id: toolUseId,
        content: content || "",
      })
    }
    messages.push({ role: "user", content: blocks.length ? blocks : [{ type: "text", text: " " }] })
  }

  const useCacheControl = options.cacheControl !== false
  const systemText = normalizeSystemPrefix(systemParts)
  let system
  if (systemText) {
    if (useCacheControl) {
      system = [{ type: "text", text: systemText, cache_control: { type: "ephemeral" } }]
    } else {
      system = systemText
    }
  }

  const normTools = normalizeTools(options.tools)
  const tools = normTools
    ? normTools.map((tool, idx) => {
      const item = {
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters,
      }
      if (useCacheControl && idx === normTools.length - 1) {
        item.cache_control = { type: "ephemeral" }
      }
      return item
    })
    : undefined

  if (useCacheControl) {
    const userTurnIndices = []
    for (let i = 0; i < messages.length; i++) {
      if (messages[i].role === "user") {
        userTurnIndices.push(i)
      }
    }
    if (userTurnIndices.length >= 2) {
      const targetIdx = userTurnIndices[userTurnIndices.length - 2]
      const targetMsg = messages[targetIdx]
      if (Array.isArray(targetMsg.content) && targetMsg.content.length > 0) {
        // Anthropic rejects cache_control on an empty text block, so stamp
        // the last block that can carry it: non-empty text, or an image.
        let targetBlockIdx = -1
        for (let i = targetMsg.content.length - 1; i >= 0; i -= 1) {
          const block = targetMsg.content[i]
          if (block === null || block === undefined) continue
          if (block.type === "image") {
            targetBlockIdx = i
            break
          }
          if (block.type === "text" && typeof block.text === "string" && block.text.trim() !== "") {
            targetBlockIdx = i
            break
          }
        }
        if (targetBlockIdx >= 0) {
          targetMsg.content[targetBlockIdx] = {
            ...targetMsg.content[targetBlockIdx],
            cache_control: { type: "ephemeral" },
          }
        }
      }
    }
  }

  return {
    model: options.model,
    max_tokens: options.maxTokens || 8192,
    stream: true,
    ...(system ? { system } : {}),
    messages,
    ...(tools && tools.length ? { tools } : {}),
    // temperature is deliberately not sent to Anthropic: the API accepts
    // only 1 while extended thinking is enabled, so forwarding the session
    // value turns every other setting into a 400.
  }
}

export function googleContents(options) {
  const contents = []
  const systemParts = []
  if (options.system) systemParts.push({ text: options.system })
  for (const message of options.messages || []) {
    if (message.role === 'system') {
      systemParts.push({ text: flattenText(message.content) })
      continue
    }
    if (message.role === 'tool') {
      const name = message.toolName || message.name || 'tool'
      const output = typeof message.content === 'string'
        ? message.content
        : (flattenText(message.content) || JSON.stringify(message.content || ''))
      contents.push({
        role: 'user',
        parts: [{
          functionResponse: {
            name,
            response: { output },
          },
        }],
      })
      continue
    }
    const role = message.role === 'assistant' ? 'model' : 'user'
    const parts = []
    const text = flattenText(message.content)
    if (text) parts.push({ text })
    const images = extractImages(message.content)
    for (const img of images) {
      const blk = toGeminiImage(img)
      if (blk) parts.push(blk)
    }
    const calls = [
      ...toolCalls(message.content),
      ...((message.tool_calls || message.toolCalls || []).map((c) => ({
        name: c.name || (c.function && c.function.name),
        arguments: c.arguments || (c.function && c.function.arguments) || '{}',
      }))),
    ]
    for (const call of calls) {
      // DSH provider-neutral tool history cannot retain Gemini's opaque thoughtSignature.
      // Gemini 3 requires one on replay after a tool result; Google's documented sentinel
      // permits reconstructed/foreign history.
      parts.push({
        functionCall: { name: call.name, args: safeJson(call.arguments) },
        thoughtSignature: 'skip_thought_signature_validator',
      })
    }
    for (const result of toolResults(message.content)) {
      const name = result.toolName || result.name || 'tool'
      const output = typeof result.content === 'string'
        ? result.content
        : (flattenText(result.content) || (result.output != null ? (typeof result.output === 'string' ? result.output : JSON.stringify(result.output)) : ''))
      parts.push({
        functionResponse: {
          name,
          response: { output },
        },
      })
    }
    if (!parts.length) parts.push({ text: '' })
    contents.push({ role, parts })
  }
  const declarations = geminiFunctionDeclarations(options.tools)
  const tools = declarations ? [{ functionDeclarations: declarations }] : undefined
  return {
    contents,
    ...(() => {
      const systemText = normalizeSystemPrefix(systemParts)
      return systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}
    })(),
    ...(tools ? { tools } : {}),
    generationConfig: {
      ...(options.temperature != null ? { temperature: options.temperature } : {}),
      ...(options.maxTokens != null ? { maxOutputTokens: options.maxTokens } : {}),
      ...((() => {
        const budget = options && (options.thinkingBudget || options.budgetTokens || (options.thinking && options.thinking.budget_tokens))
        if (budget != null && Number(budget) >= 0) {
          return { thinkingConfig: { thinkingBudget: Number(budget) } }
        }
        const eff = options && String(options.reasoningEffort || '').toLowerCase().trim()
        if (eff === 'off') return { thinkingConfig: { thinkingBudget: 0 } }
        if (eff === 'low') return { thinkingConfig: { thinkingBudget: 1024 } }
        if (eff === 'medium') return { thinkingConfig: { thinkingBudget: 8192 } }
        if (eff === 'high') return { thinkingConfig: { thinkingBudget: 24576 } }
        return {}
      })()),
    },
  }
}

function safeJson(text) {
  if (typeof text === 'object' && text !== null) return text
  try { return JSON.parse(text) } catch { return {} }
}

