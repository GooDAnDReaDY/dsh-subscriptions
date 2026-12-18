/**
 * #1224: optional account-isolated provider routes.
 *
 * In shared mode every account of a vendor sits behind one `<vendor>` route.
 * In isolated mode the first account keeps `<vendor>` and each additional
 * account gets `<vendor>-account-<index>`, with `onlyRef` pinned so a request
 * can never spill into a sibling seat.
 */

import { filterByEnabledFamilies, modelFamilyKey } from './model-families.js'

export function accountRoute(provider, index, { namespaced = false } = {}) {
  const base = namespaced ? 'subscriptions-' + provider : String(provider)
  return base + '-account-' + index
}

function limitFor(provider, modelId, limits) {
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) return null
  const exact = limits[modelId]
  if (exact && typeof exact === 'object') return exact
  const family = modelFamilyKey(provider, modelId)
  const byFamily = family ? limits[family] : null
  return byFamily && typeof byFamily === 'object' ? byFamily : null
}

function applyModelLimit(model, provider, limits) {
  if (!model || typeof model !== 'object') return model
  const limit = limitFor(provider, model.id, limits)
  if (!limit) return model
  const contextWindow = Number(limit.contextWindow)
  const maxOutputTokens = Number(limit.maxTokens ?? limit.maxOutputTokens)
  return {
    ...model,
    ...(Number.isFinite(contextWindow) && contextWindow > 0 ? { contextWindow, context: { contextWindow } } : {}),
    ...(Number.isFinite(maxOutputTokens) && maxOutputTokens > 0 ? { maxOutputTokens } : {}),
  }
}

function withProvider(value, provider) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => withProvider(item, provider))
  return { ...value, provider }
}

export class AccountRouteAdapter {
  /**
   * @param {any} adapter base vendor adapter
   * @param {{routes?: Map<string, any>, modelsForRef?: (ref: string) => Promise<any[]>|any[], familiesForRef?: (ref: string) => any, limitsForRef?: (ref: string) => any}} [options]
   */
  constructor(adapter, { routes = new Map(), modelsForRef = null, familiesForRef = null, limitsForRef = null } = {}) {
    this.adapter = adapter
    this.routes = routes
    this.modelsForRef = modelsForRef
    this.familiesForRef = familiesForRef
    this.limitsForRef = limitsForRef
  }

  get deps() {
    return this.adapter.deps
  }

  setRoutes(routes) {
    this.routes = routes instanceof Map ? routes : new Map()
  }

  target(route) {
    const value = this.routes.get(route)
    if (value) return value
    return { provider: route, ref: null, label: '' }
  }

  providerInfo(route) {
    const target = this.target(route)
    const info = this.adapter.providerInfo(target.provider)
    if (info === null || typeof info !== 'object') return info
    const suffix = target.label || target.ref || ''
    return {
      ...info,
      id: route,
      name: info.name ? info.name + (suffix ? ' · ' + suffix : '') : info.name,
    }
  }

  providerRetryPolicy(route) {
    return this.adapter.providerRetryPolicy(this.target(route).provider)
  }

  async listModels(route) {
    const target = this.target(route)
    let models = await this.adapter.listModels(target.provider)
    if (target.ref && this.modelsForRef) {
      const allowed = await this.modelsForRef(target.ref)
      if (Array.isArray(allowed) && allowed.length) {
        const ids = new Set(allowed.map((model) => String(
          typeof model === 'string' ? model : (model && (model.id || model.slug || model.name)) || '',
        )).filter(Boolean))
        models = (Array.isArray(models) ? models : []).filter((model) => ids.has(String(model && model.id)))
      }
    }
    if (target.ref && this.familiesForRef) {
      models = filterByEnabledFamilies(models, await this.familiesForRef(target.ref))
    }
    const limits = target.ref && this.limitsForRef ? await this.limitsForRef(target.ref) : null
    return Array.isArray(models)
      ? models.map((model) => withProvider(applyModelLimit(model, target.provider, limits), route))
      : models
  }

  async resolveModel(route, model, signal) {
    const target = this.target(route)
    const resolved = await this.adapter.resolveModel(target.provider, model, signal)
    const limits = target.ref && this.limitsForRef ? await this.limitsForRef(target.ref) : null
    return withProvider(applyModelLimit(resolved, target.provider, limits), route)
  }

  async prepareCall(route, model, signal) {
    const target = this.target(route)
    const prepared = await this.adapter.prepareCall(target.provider, model, signal)
    if (prepared === null || typeof prepared !== 'object') return prepared
    return {
      ...prepared,
      model: withProvider(prepared.model, route),
      stream: (options) => prepared.stream({
        ...options,
        provider: target.provider,
        ...(target.ref ? { onlyRef: target.ref } : {}),
      }),
    }
  }

  stream(options) {
    const target = this.target(options && options.provider)
    return this.adapter.stream({
      ...options,
      provider: target.provider,
      ...(target.ref ? { onlyRef: target.ref } : {}),
    })
  }

  imageRequestPricing(route, model) {
    return this.adapter.imageRequestPricing(this.target(route).provider, model)
  }
}
