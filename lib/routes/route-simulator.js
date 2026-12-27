import { safeJsonHandler, writeJson, isTrustedSettingsRequest, readBody, errorMessage } from '../http.js'
import { simulateRoute, validateSimulationBody, RouteSimulationError } from '../route-simulator.js'
import { providerBreaker } from '../provider-breaker.js'

export function registerRouteSimulatorRoutes(ctx, state) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/routing/simulate',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'POST only' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      let body
      try {
        body = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8') || '{}')
      } catch {
        writeJson(res, 400, { ok: false, error: { code: 'json', message: 'invalid json' } })
        return
      }
      try {
        validateSimulationBody(body)
        const view = typeof state.simulationAccountsView === 'function' ? state.simulationAccountsView : state.accountsView
        const accounts = await view()
        const result = simulateRoute(body, { live: state.live, accounts, providerBreaker: state.providerBreaker || providerBreaker })
        writeJson(res, 200, result)
      } catch (err) {
        if (err instanceof RouteSimulationError || err?.code === 'ROUTE_SIMULATION_INVALID') {
          writeJson(res, 400, { ok: false, error: { code: err.code || 'invalid_request', message: errorMessage(err) } })
          return
        }
        throw err
      }
    }),
  }), 'dsh-subscriptions: /routing/simulate')
}
