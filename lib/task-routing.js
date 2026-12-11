/**
 * #1191: derive what a request needs from its shape, then keep only accounts
 * whose capability manifest can serve it. The classifier is deliberately
 * conservative: unknown shapes keep the existing pool unchanged.
 */

function containsImage(node, depth = 0) {
  if (!node || depth > 8) return false
  if (Array.isArray(node)) return node.some((item) => containsImage(item, depth + 1))
  if (typeof node !== 'object') return false
  const type = String(node.type || '').toLowerCase()
  if (type === 'image' || type === 'image_url' || type === 'input_image') return true
  if (node.image_url || node.imageUrl || node.image) return true
  return containsImage(node.content, depth + 1)
    || containsImage(node.images, depth + 1)
    || containsImage(node.tool_result, depth + 1)
}

/**
 * @param {object} input
 * @param {any[]} [input.messages]
 * @param {any[]} [input.tools]
 * @param {number} [input.maxTokens]
 */
export function detectTaskRequirements({ messages = [], tools = [], maxTokens = 0 } = {}) {
  const vision = containsImage(messages)
  const toolsRequired = Array.isArray(tools) && tools.length > 0
  const serialized = JSON.stringify(messages || [])
  const estimatedInputTokens = Math.ceil(serialized.length / 4)
  const estimatedTotalTokens = estimatedInputTokens + Math.max(0, Number(maxTokens) || 0)
  return { vision, tools: toolsRequired, estimatedInputTokens, estimatedTotalTokens }
}

/** @param {object} account @param {object} requirements */
export function accountSupportsTask(account, requirements) {
  const caps = account && account.capabilities
  if (!caps || !requirements) return true
  if (requirements.vision && !caps.vision) return false
  if (requirements.tools && caps.tools === false) return false
  if (requirements.estimatedTotalTokens && caps.contextWindow
    && Number(caps.contextWindow) < requirements.estimatedTotalTokens) return false
  return true
}

/** @param {object[]} accounts @param {object} requirements */
export function filterAccountsForTask(accounts, requirements) {
  return (Array.isArray(accounts) ? accounts : []).filter((account) => accountSupportsTask(account, requirements))
}
