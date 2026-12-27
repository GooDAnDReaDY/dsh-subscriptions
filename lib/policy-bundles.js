import { Config, plainConfig } from './config-schema.js'
import { validateAdvancedConfig } from './advanced-config.js'
import { isSecretLike, sanitizeSecrets } from './secret-scan.js'

export const POLICY_SCHEMA_VERSION = 1
export const POLICY_SLICES = Object.freeze([
  'routingRules', 'taskRouting', 'scheduleRules', 'routingPresets',
  'modelEquivalence', 'quotaPlan', 'experienceMode',
])
export const POLICY_ROLE_NAMES = Object.freeze(['flagship', 'coding', 'fast', 'reasoning', 'local'])

const SLICE_TO_CONFIG = Object.freeze({
  routingRules: 'modelAccountRules',
  taskRouting: 'taskRouting',
  scheduleRules: 'scheduleRules',
  routingPresets: 'routingPresets',
  modelEquivalence: 'modelEquivalents',
  quotaPlan: 'budgets',
  experienceMode: 'experienceMode',
})

const ROLE_HINTS = {
  codex: 'flagship',
  claude: 'flagship',
  antigravity: 'flagship',
  grok: 'fast',
  kimi: 'fast',
  glm: 'fast',
  cursor: 'coding',
  kiro: 'coding',
  copilot: 'coding',
  qwen: 'coding',
  ernie: 'coding',
  spark: 'coding',
  jetbrains: 'coding',
  perplexity: 'reasoning',
  replit: 'fast',
  cody: 'coding',
  ollama: 'local',
}

function clone(value) {
  if (value === undefined) return undefined
  return JSON.parse(JSON.stringify(value))
}

function bundleError(code, message) {
  const err = /** @type {Error & { code?: string }} */ (new Error(String(message || code)))
  err.code = code
  return err
}

const LOCAL_PATH_RE = /file:\/\/|(?:^|["'\s])\/(?:home|Users|root|tmp|var|etc|opt|mnt|private)\/|[A-Za-z]:\\/

function scanForSecrets(value) {
  const text = JSON.stringify(value)
  if (isSecretLike(text) || sanitizeSecrets(text) !== text) {
    throw bundleError('SECRET_DETECTED', 'policy bundle contains a secret-like value and was refused')
  }
  if (LOCAL_PATH_RE.test(text)) {
    throw bundleError('LOCAL_PATH_DETECTED', 'policy bundle contains a local filesystem path and was refused')
  }
}

function slotRef(slot) {
  if (!slot || typeof slot !== 'object') return ''
  if (slot.ref) return String(slot.ref)
  if (!slot.provider) return ''
  return String(slot.provider).toUpperCase() + '_OAUTH_' + (Number(slot.index) || 1)
}

function collectEntities(config = {}, accounts = []) {
  const entities = []
  const seen = new Set()
  const add = (row) => {
    if (!row || typeof row !== 'object') return
    const ref = slotRef(row)
    if (!ref || seen.has(ref)) return
    seen.add(ref)
    entities.push({
      ref,
      provider: String(row.provider || '').toLowerCase(),
      index: Number(row.index) || 1,
      role: POLICY_ROLE_NAMES.includes(String(row.role || '').trim()) ? String(row.role).trim() : '',
      label: String(row.label || '').trim(),
    })
  }
  if (Array.isArray(config.slots) && config.slots.length) {
    for (const slot of config.slots) add(slot)
  } else {
    for (const account of Array.isArray(accounts) ? accounts : []) add(account)
  }
  return entities
}

function abstractRoleMap(config = {}, accounts = []) {
  const entities = collectEntities(config, accounts)
  const roles = {}
  const ids = new Map()
  const used = new Set()
  for (const entity of entities) {
    let role = entity.role
    if (!role) {
      const hint = ROLE_HINTS[entity.provider] || 'coding'
      role = !used.has(hint) ? hint : POLICY_ROLE_NAMES.find((name) => !used.has(name)) || 'reasoning'
    } else if (used.has(role)) {
      role = POLICY_ROLE_NAMES.find((name) => !used.has(name)) || role
    }
    used.add(role)
    roles[role] = { provider: entity.provider }
    ids.set(entity.ref, role)
    if (entity.label && !entity.label.includes('@')) ids.set(entity.label, role)
    ids.set(String(entity.index), role)
    ids.set(entity.provider + ':' + entity.index, role)
  }
  return { roles, ids }
}

function accountRole(value, roles, ids) {
  const raw = String(value || '').trim()
  if (!raw) return ''
  if (Object.prototype.hasOwnProperty.call(roles, raw)) return raw
  if (ids.has(raw)) return ids.get(raw)
  if (raw.includes('@')) return ''
  if (/^[A-Za-z0-9_-]+(?::|\/)\d+$/.test(raw)) {
    const provider = raw.split(/[:/]/)[0].toLowerCase()
    const role = ROLE_HINTS[provider]
    if (role && Object.prototype.hasOwnProperty.call(roles, role)) return role
  }
  if (/^[A-Za-z0-9_]+_OAUTH_\d+$/.test(raw)) {
    const provider = raw.split('_OAUTH_')[0].toLowerCase()
    const role = ROLE_HINTS[provider]
    if (role && Object.prototype.hasOwnProperty.call(roles, role)) return role
  }
  return Object.keys(roles)[0] || 'flagship'
}

function sanitizePolicySlices(config = {}, roles = {}, ids = new Map()) {
  const src = config && typeof config === 'object' ? config : {}
  const rules = Array.isArray(src.modelAccountRules) ? src.modelAccountRules : []
  const routingRules = []
  for (const rule of rules) {
    if (!rule || typeof rule !== 'object') continue
    const provider = String(rule.provider || '').trim()
    const pattern = String(rule.pattern || '').trim()
    if (!provider || !pattern) continue
    const account = accountRole(rule.account, roles, ids)
    if (!account) continue
    routingRules.push({ provider, pattern, account })
  }
  const presets = Array.isArray(src.routingPresets) ? src.routingPresets : []
  const routingPresets = []
  for (const preset of presets) {
    if (!preset || typeof preset !== 'object') continue
    const name = String(preset.name || '').trim()
    if (!name) continue
    const row = {
      name,
      provider: String(preset.provider || '').trim(),
      model: String(preset.model || '').trim(),
      effort: String(preset.effort || '').trim(),
      account: accountRole(preset.account, roles, ids),
      accountPattern: String(preset.accountPattern || '').trim(),
      fallbackChain: Array.isArray(preset.fallbackChain) ? preset.fallbackChain.map((v) => String(v || '').trim()).filter(Boolean).slice(0, 8) : [],
    }
    routingPresets.push(row)
  }
  const schedules = Array.isArray(src.scheduleRules) ? src.scheduleRules : []
  const scheduleRules = []
  for (const rule of schedules) {
    if (!rule || typeof rule !== 'object') continue
    const provider = String(rule.provider || '').trim()
    const role = accountRole(rule.account, roles, ids)
    if (!provider && !role) continue
    scheduleRules.push({
      ...(provider ? { provider } : {}),
      ...(role ? { account: role } : {}),
      from: Number(rule.from) || 0,
      to: Number(rule.to) || 0,
      days: Array.isArray(rule.days) ? rule.days.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d < 7) : [],
      tzOffsetMinutes: Number.isFinite(Number(rule.tzOffsetMinutes)) ? Number(rule.tzOffsetMinutes) : 0,
    })
  }
  const equivalents = src.modelEquivalents && typeof src.modelEquivalents === 'object' && !Array.isArray(src.modelEquivalents)
    ? clone(src.modelEquivalents)
    : {}
  const budgetsRaw = src.budgets && typeof src.budgets === 'object' && !Array.isArray(src.budgets) ? src.budgets : {}
  const quotaPlan = {}
  for (const [provider, row] of Object.entries(budgetsRaw)) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    const clean = {}
    for (const [key, value] of Object.entries(row)) {
      if (typeof value === 'number' && Number.isFinite(value)) clean[key] = value
    }
    quotaPlan[provider] = clean
  }
  const taskRouting = ['off', 'warn', 'strict'].includes(String(src.taskRouting || '')) ? String(src.taskRouting) : 'off'
  const experienceMode = ['simple', 'balanced', 'power'].includes(String(src.experienceMode || '')) ? String(src.experienceMode) : 'balanced'
  return {
    routingRules,
    taskRouting,
    scheduleRules,
    routingPresets,
    modelEquivalence: equivalents,
    quotaPlan,
    experienceMode,
  }
}

export function exportPolicyBundle(input = {}, accountsArg, metaArg) {
  let config = {}
  let accounts = []
  let meta = {}
  let nowMs = Date.now()
  if (input && typeof input === 'object' && Object.prototype.hasOwnProperty.call(input, 'config')) {
    config = input.config || {}
    accounts = input.accounts || []
    meta = input.meta || {}
    nowMs = input.nowMs || Date.now()
  } else if (input && typeof input === 'object') {
    config = input
    accounts = accountsArg || []
    meta = metaArg || {}
  }
  const rolesMap = abstractRoleMap(config, accounts)
  const policy = sanitizePolicySlices(config, rolesMap.roles, rolesMap.ids)
  const bundle = {
    schemaVersion: POLICY_SCHEMA_VERSION,
    meta: {
      name: String(meta.name || 'policy-export').trim().slice(0, 80) || 'policy-export',
      description: String(meta.description || '').trim().slice(0, 500),
      author: String(meta.author || '').trim().slice(0, 120),
      createdAt: new Date(nowMs).toISOString(),
      minPluginVersion: String(meta.minPluginVersion || '0.9.0').trim(),
    },
    roles: rolesMap.roles,
    policy,
  }
  scanForSecrets(bundle)
  return bundle
}

export function validatePolicyBundle(bundle) {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) return { ok: false, error: { code: 'INVALID_BUNDLE', message: 'bundle must be a JSON object' } }
  if (Number(bundle.schemaVersion) !== POLICY_SCHEMA_VERSION) {
    return { ok: false, error: { code: 'UNSUPPORTED_SCHEMA', message: 'unsupported policy bundle schemaVersion' } }
  }
  if (!bundle.policy || typeof bundle.policy !== 'object' || Array.isArray(bundle.policy)) {
    return { ok: false, error: { code: 'INVALID_POLICY', message: 'bundle.policy must be an object' } }
  }
  if (bundle.roles !== undefined && (typeof bundle.roles !== 'object' || Array.isArray(bundle.roles) || bundle.roles === null)) {
    return { ok: false, error: { code: 'INVALID_ROLES', message: 'bundle.roles must be an object' } }
  }
  if (bundle.meta !== undefined && (typeof bundle.meta !== 'object' || Array.isArray(bundle.meta) || bundle.meta === null)) {
    return { ok: false, error: { code: 'INVALID_META', message: 'bundle.meta must be an object' } }
  }
  const policy = bundle.policy
  for (const key of Object.keys(policy)) {
    if (!POLICY_SLICES.includes(key)) return { ok: false, error: { code: 'UNKNOWN_SLICE', message: 'unknown policy section: ' + key } }
  }
  if (policy.routingRules !== undefined && !Array.isArray(policy.routingRules)) return { ok: false, error: { code: 'INVALID_SLICE', message: 'routingRules must be an array' } }
  if (policy.scheduleRules !== undefined && !Array.isArray(policy.scheduleRules)) return { ok: false, error: { code: 'INVALID_SLICE', message: 'scheduleRules must be an array' } }
  if (policy.routingPresets !== undefined && !Array.isArray(policy.routingPresets)) return { ok: false, error: { code: 'INVALID_SLICE', message: 'routingPresets must be an array' } }
  if (policy.taskRouting !== undefined && !['off', 'warn', 'strict'].includes(String(policy.taskRouting))) return { ok: false, error: { code: 'INVALID_SLICE', message: 'taskRouting must be off, warn or strict' } }
  if (policy.experienceMode !== undefined && !['simple', 'balanced', 'power'].includes(String(policy.experienceMode))) return { ok: false, error: { code: 'INVALID_SLICE', message: 'experienceMode must be simple, balanced or power' } }
  if (policy.modelEquivalence !== undefined && (typeof policy.modelEquivalence !== 'object' || Array.isArray(policy.modelEquivalence) || policy.modelEquivalence === null)) return { ok: false, error: { code: 'INVALID_SLICE', message: 'modelEquivalence must be an object' } }
  if (policy.quotaPlan !== undefined && (typeof policy.quotaPlan !== 'object' || Array.isArray(policy.quotaPlan) || policy.quotaPlan === null)) return { ok: false, error: { code: 'INVALID_SLICE', message: 'quotaPlan must be an object' } }
  try { scanForSecrets(bundle) } catch (err) {
    return { ok: false, error: { code: err.code || 'SECRET_DETECTED', message: err.message } }
  }
  return { ok: true }
}

function localAccounts(config = {}, accounts = []) {
  const list = []
  for (const account of Array.isArray(accounts) ? accounts : []) {
    if (!account || !account.ref) continue
    if (account.configured === false) continue
    list.push({ ref: String(account.ref), provider: String(account.provider || '').toLowerCase(), role: String(account.role || '') })
  }
  if (!list.length && Array.isArray(config.slots)) {
    for (const slot of config.slots) {
      const ref = slotRef(slot)
      if (!ref || !slot.provider) continue
      list.push({ ref, provider: String(slot.provider).toLowerCase(), role: String(slot.role || '') })
    }
  }
  return list
}

function buildRoleMapping(bundle, config, accounts, warnings) {
  const roles = bundle.roles && typeof bundle.roles === 'object' ? bundle.roles : {}
  const locals = localAccounts(config, accounts)
  const mapping = {}
  for (const [role, def] of Object.entries(roles)) {
    const provider = String(def && typeof def === 'object' ? def.provider || '' : '').toLowerCase()
    const candidates = locals.filter((row) => !provider || row.provider === provider)
    const chosen = candidates.find((row) => row.role === role) || candidates[0] || null
    mapping[role] = {
      role,
      provider,
      accountRef: chosen ? chosen.ref : null,
      active: Boolean(chosen),
      ...(chosen ? {} : { reason: 'no_matching_account' }),
    }
    if (!chosen) warnings.push({ code: 'role_not_mapped', role, provider, message: 'no local account matches role ' + role + (provider ? ' (' + provider + ')' : '') })
  }
  return mapping
}

function resolveRoleValue(value, mapping, warnings, context = {}) {
  const raw = String(value || '').trim()
  if (!raw) return { ok: true, account: '' }
  const mapped = mapping[raw]
  if (!mapped) {
    warnings.push({ code: 'unknown_role', role: raw, ...context, message: 'unknown role ' + raw })
    return { ok: false, account: '' }
  }
  if (!mapped.active) {
    warnings.push({ code: 'rule_inactive', role: raw, ...context, message: 'role ' + raw + ' is not mapped; rule is inactive' })
    return { ok: false, account: '' }
  }
  return { ok: true, account: mapped.accountRef }
}

function resolvePolicySlices(bundle, mapping, warnings) {
  const policy = bundle.policy
  const resolved = {}
  if (policy.routingRules !== undefined) {
    const out = []
    policy.routingRules.forEach((rule, index) => {
      if (!rule || typeof rule !== 'object') return
      const provider = String(rule.provider || '').trim()
      const pattern = String(rule.pattern || '').trim()
      if (!provider || !pattern || !rule.account) return
      const role = resolveRoleValue(rule.account, mapping, warnings, { section: 'routingRules', index })
      if (role.ok && role.account) out.push({ provider, pattern, account: role.account })
    })
    resolved.routingRules = out
  }
  if (policy.scheduleRules !== undefined) {
    const out = []
    policy.scheduleRules.forEach((rule, index) => {
      if (!rule || typeof rule !== 'object') return
      let account = ''
      if (rule.account) {
        const role = resolveRoleValue(rule.account, mapping, warnings, { section: 'scheduleRules', index })
        if (!role.ok) return
        account = role.account
      }
      const provider = String(rule.provider || '').trim()
      if (!provider && !account) return
      out.push({
        ...(provider ? { provider } : {}),
        ...(account ? { account } : {}),
        from: Number(rule.from) || 0,
        to: Number(rule.to) || 0,
        days: Array.isArray(rule.days) ? rule.days.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d < 7) : [],
        tzOffsetMinutes: Number.isFinite(Number(rule.tzOffsetMinutes)) ? Number(rule.tzOffsetMinutes) : 0,
      })
    })
    resolved.scheduleRules = out
  }
  if (policy.routingPresets !== undefined) {
    const out = []
    policy.routingPresets.forEach((preset, index) => {
      if (!preset || typeof preset !== 'object') return
      const name = String(preset.name || '').trim()
      if (!name) return
      let account = ''
      if (preset.account) {
        const role = resolveRoleValue(preset.account, mapping, warnings, { section: 'routingPresets', index })
        if (!role.ok) return
        account = role.account
      }
      out.push({
        name,
        provider: String(preset.provider || '').trim(),
        model: String(preset.model || '').trim(),
        effort: String(preset.effort || '').trim(),
        ...(account ? { account } : {}),
        accountPattern: String(preset.accountPattern || '').trim(),
        fallbackChain: Array.isArray(preset.fallbackChain) ? preset.fallbackChain.map((v) => String(v || '').trim()).filter(Boolean).slice(0, 8) : [],
      })
    })
    resolved.routingPresets = out
  }
  if (policy.taskRouting !== undefined) resolved.taskRouting = String(policy.taskRouting)
  if (policy.modelEquivalence !== undefined) resolved.modelEquivalence = clone(policy.modelEquivalence)
  if (policy.quotaPlan !== undefined) resolved.quotaPlan = clone(policy.quotaPlan)
  if (policy.experienceMode !== undefined) resolved.experienceMode = String(policy.experienceMode)
  return resolved
}

function rawPolicySlices(config = {}) {
  const src = config && typeof config === 'object' ? config : {}
  return {
    routingRules: clone(Array.isArray(src.modelAccountRules) ? src.modelAccountRules : []),
    taskRouting: String(src.taskRouting || 'off'),
    scheduleRules: clone(Array.isArray(src.scheduleRules) ? src.scheduleRules : []),
    routingPresets: clone(Array.isArray(src.routingPresets) ? src.routingPresets : []),
    modelEquivalence: clone(src.modelEquivalents && typeof src.modelEquivalents === 'object' ? src.modelEquivalents : {}),
    quotaPlan: clone(src.budgets && typeof src.budgets === 'object' ? src.budgets : {}),
    experienceMode: String(src.experienceMode || 'balanced'),
  }
}

function slicesToPatch(slices) {
  const patch = {}
  for (const key of Object.keys(slices || {})) {
    const configKey = SLICE_TO_CONFIG[key]
    if (configKey) patch[configKey] = clone(slices[key])
  }
  return patch
}

function validateMergedConfig(currentConfig, patch) {
  try {
    const next = validateAdvancedConfig(plainConfig(Config({ ...(currentConfig || {}), ...patch })))
    return { ok: true, config: next }
  } catch (err) {
    return { ok: false, error: { code: 'INVALID_CONFIG', message: String((err && err.message) || err) } }
  }
}

export function previewPolicyImport(input = {}, currentConfigArg, accountsArg) {
  const positional = !(input && typeof input === 'object' && Object.prototype.hasOwnProperty.call(input, 'bundle'))
  const bundle = positional ? input : input.bundle
  const currentConfig = positional ? (currentConfigArg || {}) : (input.currentConfig || {})
  const accounts = positional ? (accountsArg || []) : (input.accounts || [])
  const checked = validatePolicyBundle(bundle)
  if (!checked.ok) return checked
  const warnings = []
  const mapping = buildRoleMapping(bundle, currentConfig, accounts, warnings)
  const resolved = resolvePolicySlices(bundle, mapping, warnings)
  const patch = slicesToPatch(resolved)
  const validated = validateMergedConfig(currentConfig, patch)
  if (!validated.ok) return validated
  const before = rawPolicySlices(currentConfig)
  const after = rawPolicySlices(validated.config)
  const sections = POLICY_SLICES.map((key) => {
    const beforeValue = before[key]
    const afterValue = after[key]
    const changed = JSON.stringify(beforeValue) !== JSON.stringify(afterValue)
    return { key, changed, before: beforeValue, after: afterValue }
  })
  return {
    ok: true,
    bundle: { schemaVersion: bundle.schemaVersion, meta: clone(bundle.meta || {}), roles: clone(bundle.roles || {}) },
    mapping: Object.values(mapping),
    warnings,
    diff: { sections, changed: sections.filter((row) => row.changed).map((row) => row.key) },
    patch,
    policy: resolved,
  }
}

export function applyPolicyBundle(input = {}, currentConfigArg, accountsArg, nowMsArg) {
  const positional = !(input && typeof input === 'object' && Object.prototype.hasOwnProperty.call(input, 'bundle'))
  const bundle = positional ? input : input.bundle
  const currentConfig = positional ? (currentConfigArg || {}) : (input.currentConfig || {})
  const accounts = positional ? (accountsArg || []) : (input.accounts || [])
  const nowMs = positional ? (nowMsArg || Date.now()) : (input.nowMs || Date.now())
  const preview = previewPolicyImport({ bundle, currentConfig, accounts })
  if (!preview.ok) return preview
  const backup = {
    createdAt: new Date(nowMs).toISOString(),
    slices: rawPolicySlices(currentConfig),
  }
  return {
    ok: true,
    patch: preview.patch,
    config: { ...(currentConfig || {}), ...preview.patch },
    backup,
    preview,
    meta: clone(bundle.meta || {}),
  }
}

export function rollbackPolicyConfig(input = {}, backupArg) {
  const positional = !(input && typeof input === 'object' && (Object.prototype.hasOwnProperty.call(input, 'currentConfig') || Object.prototype.hasOwnProperty.call(input, 'backup')))
  const currentConfig = positional ? (input || {}) : (input.currentConfig || {})
  const backup = positional ? (backupArg || {}) : (input.backup || {})
  if (!backup || !backup.slices || typeof backup.slices !== 'object') {
    return { ok: false, error: { code: 'NO_BACKUP', message: 'no policy backup is available' } }
  }
  const patch = slicesToPatch(backup.slices)
  const validated = validateMergedConfig(currentConfig, patch)
  if (!validated.ok) return validated
  return { ok: true, patch, config: validated.config, backup }
}

const policyBackups = []

export function pushPolicyBackup(backup) {
  if (!backup || typeof backup !== 'object') return false
  policyBackups.push(backup)
  while (policyBackups.length > 10) policyBackups.shift()
  return true
}

export function popPolicyBackup() {
  return policyBackups.pop() || null
}

export function getPolicyBackupCount() {
  return policyBackups.length
}

export function resetPolicyBackupsForTests() {
  policyBackups.length = 0
}
