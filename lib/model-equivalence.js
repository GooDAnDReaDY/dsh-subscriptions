/**
 * #1192: an explicit model-equivalence graph. Mappings are user-owned because
 * vendor model ids and plans change faster than the plugin: the graph never
 * invents a target, and unknown models fall through to the existing heuristic.
 */

function normalized(value) {
  return String(value || '').trim().toLowerCase()
}

/**
 * @param {string} sourceModel
 * @param {string} targetProvider
 * @param {Record<string, Record<string, string>>} [equivalents]
 * @returns {string|null}
 */
export function resolveEquivalentModel(sourceModel, targetProvider, equivalents = {}) {
  if (!sourceModel || !targetProvider || !equivalents || typeof equivalents !== 'object') return null
  const provider = normalized(targetProvider)
  const exact = equivalents[sourceModel] || equivalents[normalized(sourceModel)]
  if (exact && typeof exact === 'object' && typeof exact[provider] === 'string' && exact[provider].trim()) {
    return exact[provider].trim()
  }
  // Tier aliases: a key such as "claude-opus" matches "claude-opus-4-2026".
  const model = normalized(sourceModel)
  for (const [tier, targets] of Object.entries(equivalents)) {
    if (!targets || typeof targets !== 'object' || !model.includes(normalized(tier))) continue
    if (typeof targets[provider] === 'string' && targets[provider].trim()) return targets[provider].trim()
  }
  return null
}

/** Validate the graph shape so a typo is reported instead of silently ignored. */
export function validateEquivalents(equivalents) {
  if (equivalents == null) return {}
  if (typeof equivalents !== 'object' || Array.isArray(equivalents)) {
    throw new Error('modelEquivalents must be an object of model -> provider -> model')
  }
  const out = {}
  for (const [model, targets] of Object.entries(equivalents)) {
    if (!targets || typeof targets !== 'object' || Array.isArray(targets)) {
      throw new Error('modelEquivalents[' + model + '] must be an object of provider -> model')
    }
    out[model] = {}
    for (const [provider, target] of Object.entries(targets)) {
      if (typeof target !== 'string' || !target.trim()) {
        throw new Error('modelEquivalents[' + model + '][' + provider + '] must be a model id')
      }
      out[model][provider] = target.trim()
    }
  }
  return out
}
