/**
 * #1191: derive what a request needs from its shape, then keep only accounts
 * whose capability manifest can serve it. The classifier is deliberately
 * conservative: unknown shapes keep the existing pool unchanged.
 */

// #1206: images arrive hydrated as base64 data URLs. A provider charges a
// roughly fixed vision price per image, not one token per base64 character.
const IMAGE_TOKEN_ESTIMATE = 1600

function isImagePart(node) {
  const type = String(node.type || '').toLowerCase()
  if (type === 'image' || type === 'image_url' || type === 'input_image') return true
  return Boolean(node.image_url || node.imageUrl || node.image || node.inlineData || node.inline_data)
}

function estimateTextChars(node, stats, depth = 0) {
  if (node == null || depth > 8) return 0
  if (typeof node === 'string') return node.length
  if (typeof node !== 'object') return 0
  if (Array.isArray(node)) {
    let chars = 0
    for (const item of node) chars += estimateTextChars(item, stats, depth + 1)
    return chars
  }
  if (isImagePart(node)) {
    stats.images += 1
    return 0
  }
  let chars = 0
  for (const value of Object.values(node)) chars += estimateTextChars(value, stats, depth + 1)
  return chars
}

/**
 * @param {object} input
 * @param {any[]} [input.messages]
 * @param {any[]} [input.tools]
 * @param {number} [input.maxTokens]
 */
export function detectTaskRequirements({ messages = [], tools = [], maxTokens = 0 } = {}) {
  const stats = { images: 0 }
  const textChars = estimateTextChars(messages || [], stats)
  const textTokens = Math.ceil(textChars / 4)
  const imageTokens = stats.images * IMAGE_TOKEN_ESTIMATE
  const estimatedInputTokens = textTokens + imageTokens
  const estimatedTotalTokens = estimatedInputTokens + Math.max(0, Number(maxTokens) || 0)
  return {
    vision: stats.images > 0,
    tools: Array.isArray(tools) && tools.length > 0,
    images: stats.images,
    estimatedInputTokens,
    estimatedTotalTokens,
  }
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
