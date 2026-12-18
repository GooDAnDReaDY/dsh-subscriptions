/**
 * #1224: optional account-isolated provider routes.
 *
 * In shared mode every account of a vendor sits behind one `<vendor>` route.
 * In isolated mode the first account keeps `<vendor>` and each additional
 * account gets `<vendor>-account-<index>`, with `onlyRef` pinned so a request
 * can never spill into a sibling seat.
 */

export function accountRoute(provider, index, { namespaced = false } = {}) {
  const base = namespaced ? 'subscriptions-' + provider : String(provider)
  return base + '-account-' + index
}

function withProvider(value, provider) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => withProvider(item, provider))
  return { ...value, provider }
}

export class AccountRouteAdapter {
  /**
   * @param {any} adapter base vendor adapter
   * @param {{routes?: Map<string, any>, modelsForRef?: (ref: string) => Promise<any[]>|any[]}} [options]
   */
  constructor(adapter, { routes = new Map(), modelsForRef = null } = {}) {
    this.adapter = adapter
    this.routes = routes
    this.modelsForRef = modelsForRef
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
    return Array.isArray(models) ? models.map((model) => withProvider(model, route)) : models
  }

  async resolveModel(route, model, signal) {
    const target = this.target(route)
    return withProvider(await this.adapter.resolveModel(target.provider, model, signal), route)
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
