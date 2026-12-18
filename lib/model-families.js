/**
 * #1224: evergreen model-family grouping.
 *
 * Vendor catalogs often contain several dated snapshots of the same family.
 * The picker shows the newest one, while resolveModel still searches the full
 * catalog so historical sessions keep working.
 */

function normalized(value) {
  return String(value || '').toLowerCase().trim()
}

/**
 * @param {string} provider
 * @param {string} modelId
 * @returns {string|null} family key, or null when the id is not groupable
 */
export function modelFamilyKey(provider, modelId) {
  const id = normalized(modelId)
  if (!id) return null
  const p = normalized(provider)

  if (p === 'claude' || id.startsWith('claude-')) {
    const versionFirst = id.match(/^claude-\d+(?:[.-]\d+)?-(opus|sonnet|haiku|fable)/)
    if (versionFirst) return 'claude-' + versionFirst[1]
    const familyFirst = id.match(/^claude-(opus|sonnet|haiku|fable)/)
    if (familyFirst) return 'claude-' + familyFirst[1]
    return null
  }

  const gpt = id.match(/^gpt-(\d+)(?:[.-](\d+))?/)
  if (gpt) {
    if (Number(gpt[1]) >= 5) return 'gpt-' + gpt[1]
    return 'gpt-4o'
  }

  const gemini = id.match(/^gemini-(\d+)/)
  if (gemini) return 'gemini-' + gemini[1]

  const grok = id.match(/^grok-(\d+)/)
  if (grok) return 'grok-' + grok[1]

  const kimi = id.match(/^kimi-([a-z0-9]+)/)
  if (kimi) return 'kimi-' + kimi[1]

  const qwen = id.match(/^qwen([\d.-]*)/)
  if (qwen) return 'qwen' + qwen[1].replace(/\./g, '-')

  const glm = id.match(/^glm-(\d+)/)
  if (glm) return 'glm-' + glm[1]

  return null
}

/**
 * Sortable version score; dates win, then numeric segments.
 * @param {string} modelId
 * @returns {number[]}
 */
export function modelVersionScore(modelId) {
  const id = normalized(modelId)
  const date = id.match(/(?:^|[-_.])(20\d{6})(?:[-_.]|$)/)
  if (date) return [Number(date[1])]
  const numbers = id.match(/\d+/g)
  return numbers ? numbers.map(Number) : [0]
}

function compareScore(a, b) {
  const length = Math.max(a.length, b.length)
  for (let i = 0; i < length; i += 1) {
    const av = a[i] ?? -1
    const bv = b[i] ?? -1
    if (av !== bv) return av < bv ? -1 : 1
  }
  return 0
}

/**
 * Keep only the newest model of each family; ungrouped ids are preserved.
 * @param {any[]} models
 * @returns {any[]}
 */
export function latestPerFamily(models) {
  const out = []
  const best = new Map()
  for (const model of Array.isArray(models) ? models : []) {
    if (!model || !model.id) { out.push(model); continue }
    const family = modelFamilyKey(model.provider, model.id)
    if (!family) { out.push(model); continue }
    const current = best.get(family)
    const score = modelVersionScore(model.id)
    if (!current) {
      best.set(family, { model, score, position: out.length })
      out.push(model)
      continue
    }
    if (compareScore(score, current.score) > 0) {
      out[current.position] = model
      best.set(family, { model, score, position: current.position })
    }
  }
  return out
}

/**
 * Filter models by an account's enabled families. A null/empty list means all.
 * @param {any[]} models
 * @param {string[]|null} families
 */
export function filterByEnabledFamilies(models, families) {
  if (!Array.isArray(families) || !families.length) return models
  const allowed = new Set(families.map(normalized).filter(Boolean))
  return (Array.isArray(models) ? models : []).filter((model) => {
    if (!model || !model.id) return true
    const family = modelFamilyKey(model.provider, model.id)
    return !family || allowed.has(family)
  })
}
