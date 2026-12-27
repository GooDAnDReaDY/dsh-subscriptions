import { ignoreError } from './catch-log.js'
import { inspectAccountCapabilities } from './capabilities.js'
import { extractBillingInfo } from './billing.js'
import { calculatePacingRunway } from './forecast.js'
import { calculateValueDelivered } from './pricing.js'
import { sanitizeSecrets } from './secret-scan.js'
import { notifyBillingAlert } from './alerts.js'
import { defaultConcurrencyQueue } from './concurrency-queue.js'
import { normalizeSlots } from './accounts.js'
import { credentialStorageProtection } from './account-master-key.js'
import { defaultQualitySentinel } from './quality-sentinel.js'
import {
  inspectGoogleAccount,
  antigravityMetadata,
  antigravityIdentityHeaders,
} from './code-assist.js'
import {
  computeEffectiveResetAt,
  formatRollingCountdown,
  VENDOR_WINDOW_MS,
} from './reset-clock.js'

async function enrichAntigravityAccount(slot, info, store, fetch) {
  if (!info.configured || slot.provider !== 'antigravity') return info
  let blob
  try { blob = await store.loadBlob(slot.ref) } catch { return info }
  if (blob.validationUrl) {
    return {
      ...info,
      validationUrl: blob.validationUrl,
      validationMessage: blob.validationMessage || info.validationMessage || '',
      paidTierName: blob.paidTierName || info.paidTierName || '',
      plan: blob.plan || info.plan || blob.paidTierName || info.paidTierName || '',
    }
  }
  try {
    const fresh = await store.ensureFresh(slot.provider, blob, slot.ref)
    const probe = await inspectGoogleAccount(fetch, fresh.accessToken, {
      metadata: antigravityMetadata(fresh.projectId || ''),
      extraHeaders: antigravityIdentityHeaders(fresh.projectId || ''),
      projectId: fresh.projectId,
    })
    const next = { ...fresh }
    if (probe.projectId && probe.projectId !== fresh.projectId) next.projectId = probe.projectId
    if (probe.paidTierId) next.paidTierId = probe.paidTierId
    if (probe.paidTierName) next.paidTierName = probe.paidTierName
    if (probe.validation?.validationUrl) {
      next.validationUrl = probe.validation.validationUrl
      next.validationMessage = probe.validation.message || ''
      await store.saveBlob(slot.ref, next)
      return {
        ...info,
        validationUrl: next.validationUrl,
        validationMessage: next.validationMessage,
        paidTierName: next.paidTierName || '',
        plan: info.plan || next.paidTierName || '',
      }
    }
    if (probe.notice?.message) {
      next.accountNotice = probe.notice.message
      await store.saveBlob(slot.ref, next)
      return {
        ...info,
        accountNotice: next.accountNotice,
        paidTierName: next.paidTierName || '',
        plan: info.plan || next.paidTierName || '',
      }
    }
    if (probe.projectId || probe.paidTierId) await store.saveBlob(slot.ref, next)
    return {
      ...info,
      paidTierName: next.paidTierName || info.paidTierName || '',
      plan: info.plan || next.paidTierName || '',
    }
  } catch (err) { ignoreError("accounts-view.js: keep settings responsive", err) }
  return info
}

export async function createAccountsView({ live, store, fetch, pmL, pmE, concurrencyQueue = defaultConcurrencyQueue, history = null, readOnly = false }) {
  const out = []
  const qStats = (concurrencyQueue && typeof concurrencyQueue.stats === 'function') ? concurrencyQueue.stats() : null
  const now = Date.now()
  // #50: the card shows this before the first save; no per-account badge
  // exists yet. It is global, but repeated on rows so older clients ignore it.
  const credentialStorage = credentialStorageProtection(live())
  for (const slot of normalizeSlots(live().slots)) {
    const rawInfo = await store.describeRef(slot.ref, null, { readOnly })
    // #1262: the route simulator must not probe vendors or save refreshed blobs.
    const info = readOnly ? rawInfo : await enrichAntigravityAccount(slot, rawInfo, store, fetch)
    const effectiveResetAt = computeEffectiveResetAt(info, slot.provider)
    const resetCountdown = effectiveResetAt ? formatRollingCountdown(effectiveResetAt, 'en') : ''
    const slotQ = (qStats && qStats.byKey && qStats.byKey[slot.ref]) || { active: 0, queued: 0 }

    let blob = null
    try { blob = await store.loadBlob(slot.ref) } catch (err) { ignoreError("accounts-view.js: best effort", err) }

    // #556: Capability matrix
    const capabilities = inspectAccountCapabilities(slot.provider, blob, info)

    // #558: Billing cycle & payment status
    const billing = extractBillingInfo(blob, slot, now)
    if (!readOnly && (billing.paymentFailed || billing.isOverdue)) {
      try {
        notifyBillingAlert({
          ref: slot.ref,
          provider: slot.provider,
          status: billing.status,
          renewsAt: billing.renewsAt,
          webhookUrl: live()?.webhookUrl,
          fetchImpl: fetch,
          nowMs: now,
        })
      } catch (err) { ignoreError("accounts-view.js: best-effort alert", err) }
    }

    // #559: Quota pacing runway
    const remPct = info.quota?.remainingPercent != null
      ? Number(info.quota.remainingPercent)
      : (info.usagePercent != null ? Math.max(0, 100 - Number(info.usagePercent)) : null)
    const runway = calculatePacingRunway(remPct, info.pacePerHour, effectiveResetAt, now)

    // #561: Value delivered & equivalent API cost
    const accTelem = history && typeof history.accountTelemetry === 'function' ? history.accountTelemetry(slot.ref) : null
    const valueDelivered = calculateValueDelivered({
      promptTokens: accTelem?.totalPromptTokens || 0,
      completionTokens: accTelem?.totalOutputTokens || 0,
      cacheReadTokens: accTelem?.totalCacheReadTokens || 0,
      subscriptionCost: slot.monthlyCost,
    })

    out.push({
      provider: slot.provider,
      index: slot.index,
      ref: slot.ref,
      activeStreams: slotQ.active || 0,
      queuedStreams: slotQ.queued || 0,
      maxConcurrency: slot.maxConcurrency !== undefined ? slot.maxConcurrency : ((live() && live().accountMaxConcurrency) || 1),
      label: pmL ? pmL(slot.label || info.label) : (slot.label || info.label),
      email: typeof pmE === 'function' ? pmE(info.email || '') : String(info.email || ''),
      plan: info.plan || info.paidTierName || '',
      avatarUrl: info.avatarUrl || '',
      scopes: Array.isArray(info.scopes) ? info.scopes : [],
      scopeWarning: info.scopeWarning || '',
      selectedOrgId: info.selectedOrgId || '',
      selectedOrgName: info.selectedOrgName || '',
      organizations: Array.isArray(info.organizations) ? info.organizations : [],
      isEncryptedAtRest: Boolean(info.isEncryptedAtRest),
      credentialStorage,
      // #50: only Kiro offers local-session recovery; expose the per-account
      // opt-in so the card can render and change it without guessing.
      ...(slot.provider === 'kiro' ? { localRecovery: blob?.localRecovery === true } : {}),
      isRevoked: Boolean(info.isRevoked),
      authWarning: info.authWarning || '',
      configured: info.configured,
      writable: info.writable,
      cooldownUntil: info.cooldownUntil,
      // Issue 303: expose the cooldown scope and quarantine so the card can
      // explain why only some models are blocked.
      cooldownFamilies: info.cooldownFamilies || null,
      cooldownModels: info.cooldownModels || null,
      quarantineUntil: info.quarantineUntil || 0,
      quarantineReason: info.quarantineReason || null,
      healthScore: info.healthScore,
      healthBadge: info.healthBadge,
      // #1268: worst model quality for this account, if the sentinel has
      // enough samples for one. Numeric score and a reason code only.
      quality: defaultQualitySentinel.forAccount(slot.ref, now),
      usagePercent: info.usagePercent,
      // #1122: the row is assembled field by field, so anything not listed here
      // silently disappears. Without this the pool status and media selection
      // never see the credit flag and keep blocking a funded account.
      creditsAvailable: info.creditsAvailable === true,
      usageAt: info.usageAt || null,
      monthlyCost: slot.monthlyCost == null ? null : Number(slot.monthlyCost),
      quota: info.quota || null,
      usage: info.usage || null,
      resetAt: effectiveResetAt || (info.quota && info.quota.resetAt) || null,
      resetCountdown: resetCountdown || '',
      resetWindowMs: VENDOR_WINDOW_MS[slot.provider] || 0,
      requests: store.getRequestCount(slot.ref) || null,
      refreshError: info.refreshError ? sanitizeSecrets(info.refreshError) : '',
      validationUrl: info.validationUrl || '',
      validationMessage: info.validationMessage ? sanitizeSecrets(info.validationMessage) : '',
      accountNotice: info.accountNotice ? sanitizeSecrets(info.accountNotice) : '',
      paidTierName: info.paidTierName || '',
      lastPingMs: info.lastPingMs ?? null,
      latencyGrade: info.latencyGrade ?? null,
      lastProbe: info.lastProbe || null,
      lastDoctorVerdict: info.lastDoctorVerdict || null,
      availableModels: info.availableModels || null,
      enabled: slot.enabled !== false,
      poolEnabled: slot.poolEnabled !== false,
      isDefault: !!slot.isDefault,
      proxyBypass: Array.isArray(slot.proxyBypass) ? slot.proxyBypass : [],
      independentEntry: slot.independentEntry === true,
      independentAlias: slot.independentAlias || '',
      ...(Array.isArray(slot.enabledFamilies) ? { enabledFamilies: slot.enabledFamilies } : {}),
      ...(slot.modelLimits && typeof slot.modelLimits === 'object' ? { modelLimits: slot.modelLimits } : {}),
      ...(Array.isArray(slot.poolModels) ? { poolModels: slot.poolModels } : {}),
      credentialError: info.credentialError || null,
      duplicateOf: info.duplicateOf || null,
      capabilities,
      billing,
      renewsAt: billing.renewsAt,
      renewalCountdown: billing.renewalCountdown,
      billingWarning: billing.warning,
      runwayMs: runway.runwayMs,
      runwayText: runway.runwayText,
      pacingStatus: runway.pacingStatus,
      valueDelivered,
    })
  }
  return out
}
