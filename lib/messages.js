/**
 * Public message API. The implementation lives in three modules:
 *   - messages-shared.js     text/tool flattening and id normalisers
 *   - messages-openai.js     OpenAI-compatible chat/tools payloads
 *   - messages-providers.js  Codex / Anthropic / Gemini payload builders
 * This module keeps the original import surface stable; modelCatalog stays here
 * because it is provider-neutral.
 *
 * Split out when the file crossed the 600-line guideline (audit 2026-11-29).
 */
export * from './messages-openai.js'
export * from './messages-providers.js'
export { normalizeCodexCallId, normalizeSystemPrefix } from './messages-shared.js'

export function modelCatalog(provider, list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const entry of list) {
    if (!entry) continue
    if (typeof entry === 'string') {
      out.push({ provider, id: entry, name: entry })
      continue
    }
    if (typeof entry === 'object') {
      const id = entry.id || entry.slug || entry.name
      if (!id) continue
      out.push({
        provider,
        id,
        name: entry.name || entry.display_name || id,
        ...(entry.description ? { description: entry.description } : {}),
        ...(entry.contextWindow || entry.context_window ? { contextWindow: entry.contextWindow || entry.context_window } : {}),
        ...(entry.reasoning != null ? { reasoning: entry.reasoning } : {}),
        ...(entry.inputModalities || entry.input_modalities ? { inputModalities: entry.inputModalities || entry.input_modalities } : {}),
      })
    }
  }
  return out
}
