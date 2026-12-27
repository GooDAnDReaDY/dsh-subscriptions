import { Config, plainConfig, revisionOf } from '../config-schema.js'
import { errorMessage, isTrustedSettingsRequest, readBody, safeJsonHandler, writeJson } from '../http.js'
import { normalizeSlots } from '../accounts.js'
import { oauthRef, parseOauthRef, isProvider } from '../refs.js'
import { calculateSubscriptionRoi, mergeBillingMeta } from '../subscription-roi.js'

function parseAccountId(rawId) {
  const id = String(rawId || '').trim()
  if (!id || id.length > 80) return null
  const direct = parseOauthRef(id)
  if (direct && isProvider(direct.provider)) return direct
  const pieces = id.split(':')
  if (pieces.length === 2) {
    const provider = pieces[0].toLowerCase()
    const index = Number(pieces[1])
    if (isProvider(provider) && Number.isInteger(index) && index >= 1) return { provider, index }
  }
  return null
}

async function readJson(req, maxBytes = 16 * 1024) {
  const raw = await readBody(req, maxBytes)
  const text = raw.toString('utf8').trim()
  if (!text) return {}
  const parsed = JSON.parse(text)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('body must be a JSON object')
  return parsed
}

export function registerRoiRoutes(ctx, state) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-subscriptions/roi',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'GET only' } })
        return
      }
      if (!isTrustedSettingsRequest(req, ctx)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
        return
      }
      try {
        const cfg = liveConfig(state)
        const accounts = typeof state.accountsView === 'function' ? await state.accountsView() : []
        const historyRows = state.history && typeof state.history.all === 'function' ? state.history.all() : []
        const result = calculateSubscriptionRoi({
          slots: normalizeSlots(cfg.slots),
          accounts,
          historyRows,
          config: cfg.roiAdvisor,
          nowMs: Date.now(),
        })
        writeJson(res, 200, { ok: true, ...result, roi: result })
      } catch (err) {
        writeJson(res, 500, { ok: false, error: { code: 'ROI_FAILED', message: errorMessage(err, 200) } })
      }
    }),
  }), 'dsh-subscriptions: /roi')
}

function liveConfig(state) {
  return typeof state.live === 'function' ? (state.live() || {}) : (state.live || {})
}

export async function handleBillingMetaUpdate(ctx, state, req, res, rawId) {
  if (req.method !== 'PUT') {
    writeJson(res, 405, { ok: false, error: { code: 'method', message: 'PUT only' } })
    return
  }
  if (!isTrustedSettingsRequest(req, ctx)) {
    writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin only' } })
    return
  }
  const parsed = parseAccountId(rawId)
  if (!parsed) {
    writeJson(res, 400, { ok: false, error: { code: 'INVALID_REF', message: 'invalid account id' } })
    return
  }
  const ref = oauthRef(parsed.provider, parsed.index)
  let payload
  try {
    payload = await readJson(req)
  } catch (err) {
    writeJson(res, 400, { ok: false, error: { code: 'json', message: errorMessage(err, 160) } })
    return
  }
  const cfg = liveConfig(state)
  const slots = Array.isArray(cfg.slots) ? cfg.slots : []
  const index = slots.findIndex((slot) => slot && slot.provider === parsed.provider && Number(slot.index || 1) === parsed.index)
  if (index < 0) {
    writeJson(res, 404, { ok: false, error: { code: 'not_found', message: 'account slot not found' } })
    return
  }
  const current = slots[index]
  const existingExtra = {
    monthlyCostUsd: current.monthlyCostUsd ?? current.monthlyCost,
    currency: current.currency,
    billingCycle: current.billingCycle,
    renewalDay: current.renewalDay,
    nextRenewalDate: current.nextRenewalDate,
    autoRenew: current.autoRenew,
    notes: current.notes ?? current.billingNotes,
  }
  const merged = mergeBillingMeta(current.billingMeta || {}, payload, existingExtra)
  if (!merged.ok) {
    writeJson(res, 400, { ok: false, error: { code: 'INVALID_BILLING_META', message: merged.error } })
    return
  }
  const nextSlot = {
    ...current,
    billingMeta: merged.billingMeta,
    ...(merged.billingMeta.monthlyCostUsd != null ? { monthlyCost: merged.billingMeta.monthlyCostUsd } : {}),
  }
  const settings = typeof state.getSettingsApi === 'function' ? state.getSettingsApi() : null
  if (!settings) {
    writeJson(res, 409, { ok: false, error: { code: 'NO_SETTINGS', message: 'settings service is unavailable' } })
    return
  }
  try {
    const nextSlots = slots.slice()
    nextSlots[index] = nextSlot
    const parsedConfig = plainConfig(Config({ ...cfg, slots: nextSlots }))
    await settings.replace(parsedConfig, revisionOf(settings))
  } catch (err) {
    writeJson(res, 400, { ok: false, error: { code: 'SAVE_FAILED', message: errorMessage(err, 200) } })
    return
  }
  writeJson(res, 200, { ok: true, ref, provider: parsed.provider, index: parsed.index, billingMeta: merged.billingMeta })
}
