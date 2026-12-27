import { LlmError } from '@deepseek-ai/dsh-llm'
import { openaiMessages, openaiTools, modelCatalog } from '../messages.js'
import { openaiChatStream, readJson, httpError , readErrorBody } from '../wire.js'
import { asUsageSnapshot } from '../usage.js'
import {
  buildKiroConversation,
  streamKiroEvents,
  parseKiroModels,
  parseKiroUsage,
  refreshKiroOidc,
  refreshKiroSocial,
  isAwsRegion,
  KiroEventError,
} from '../kiro-wire.js'

export const id = 'kiro'

const KIRO_API_BASE = 'https://prod.us-east-1.auth.desktop.kiro.dev'
const KIRO_MODELS = [
  {
    id: 'claude-sonnet-5',
    name: 'Claude Sonnet 5 (Kiro)',
    contextWindow: 1000000,
    maxTokens: 64000,
    inputModalities: ['text', 'image'],
    reasoning: { efforts: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }] },
  },
  {
    id: 'claude-opus-5',
    name: 'Claude Opus 5 (Kiro)',
    contextWindow: 1000000,
    maxTokens: 64000,
    inputModalities: ['text', 'image'],
  },
  {
    id: 'gpt-5.6-luna',
    name: 'GPT-5.6 Luna (Kiro)',
    contextWindow: 272000,
    maxTokens: 64000,
    inputModalities: ['text', 'image'],
  },
  {
    id: 'claude-sonnet-4.6',
    name: 'Claude Sonnet 4.6 (Kiro)',
    contextWindow: 200000,
    maxTokens: 64000,
    inputModalities: ['text'],
  },
]

export function providerInfo() {
  return { id, name: 'AWS Kiro' }
}

export function defaults() {
  return {
    apiBase: KIRO_API_BASE,
    models: KIRO_MODELS.map((m) => m.id),
    ssoRegion: 'us-east-1',
    startUrl: KIRO_START_URL,
  }
}

export function authorizeUrl() {
  // Kiro has no generic browser OAuth endpoint: use AWS SSO device login or the
  // local Kiro IDE / kiro-cli session instead of a dead portal URL.
  throw new Error('AWS Kiro uses Device login or Import local session; browser OAuth is not supported.')
}

const KIRO_START_URL = 'https://view.awsapps.com/start'
const KIRO_DEVICE_SCOPES = [
  'codewhisperer:completions',
  'codewhisperer:analysis',
  'codewhisperer:conversations',
]
const KIRO_DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'
// Kiro registers against this fixed AWS IAM Identity Center issuer.
const KIRO_OIDC_ISSUER = 'https://identitycenter.amazonaws.com/ssoins-722374e8c3c8e6c6'

function oidcBase(region) {
  return `https://oidc.${region}.amazonaws.com`
}

function assertStartUrl(value) {
  let url
  try {
    url = new URL(String(value || KIRO_START_URL))
  } catch {
    throw new Error('AWS Kiro start URL is invalid')
  }
  if (url.protocol !== 'https:' || !/(^|\.)awsapps\.com$/i.test(url.hostname)) {
    throw new Error('AWS Kiro start URL must be an https awsapps.com portal')
  }
  return url.toString()
}

async function postDeviceJson(impl, url, body) {
  const res = await impl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  })
  let json = null
  try { json = await res.json() } catch { json = null }
  if (!res.ok) {
    const detail = json && (json.error_description || json.message || json.error) || `HTTP ${res.status}`
    throw httpError(res.status, String(detail), 'DEVICE')
  }
  return json && typeof json === 'object' ? json : {}
}

export async function deviceStart(cfg = {}, fetchImpl = fetch) {
  const impl = fetchImpl || fetch
  const region = String(cfg.ssoRegion || 'us-east-1')
  if (!isAwsRegion(region)) throw new Error('AWS Kiro region is invalid')
  const startUrl = assertStartUrl(cfg.startUrl)
  const register = await postDeviceJson(impl, `${oidcBase(region)}/client/register`, {
    clientName: 'kiro-oauth-client',
    clientType: 'public',
    scopes: KIRO_DEVICE_SCOPES,
    grantTypes: [KIRO_DEVICE_GRANT, 'refresh_token'],
    issuerUrl: KIRO_OIDC_ISSUER,
  })
  const clientId = String(register.clientId || '')
  const clientSecret = String(register.clientSecret || '')
  if (!clientId || !clientSecret) throw httpError(502, 'AWS SSO client registration is incomplete', 'DEVICE')
  const auth = await postDeviceJson(impl, `${oidcBase(region)}/device_authorization`, {
    clientId,
    clientSecret,
    startUrl,
  })
  const deviceCode = String(auth.deviceCode || '')
  const userCode = String(auth.userCode || '')
  const authUrl = String(auth.verificationUriComplete || auth.verificationUri || '')
  if (!deviceCode || !userCode || !authUrl) throw httpError(502, 'AWS SSO device authorization is incomplete', 'DEVICE')
  return {
    userCode,
    deviceAuthId: deviceCode,
    intervalMs: Math.max(5, Number(auth.interval) || 5) * 1000,
    authUrl,
    session: {
      clientId,
      clientSecret,
      ssoRegion: region,
      startUrl,
      clientSecretExpiresAt: Number(register.clientSecretExpiresAt) > 0
        ? Number(register.clientSecretExpiresAt) * 1000
        : 0,
    },
  }
}

export async function devicePoll(cfg = {}, session = {}, fetchImpl = fetch) {
  const impl = fetchImpl || fetch
  const region = String(session.ssoRegion || cfg.ssoRegion || 'us-east-1')
  if (!isAwsRegion(region)) throw new Error('AWS Kiro region is invalid')
  const clientId = String(session.clientId || cfg.clientId || '')
  const clientSecret = String(session.clientSecret || cfg.clientSecret || '')
  const deviceCode = String(session.deviceAuthId || '')
  if (!clientId || !clientSecret || !deviceCode) {
    throw httpError(400, 'AWS SSO device session is incomplete', 'DEVICE')
  }
  const res = await impl(`${oidcBase(region)}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      clientId,
      clientSecret,
      deviceCode,
      grantType: KIRO_DEVICE_GRANT,
    }),
  })
  let json = null
  try { json = await res.json() } catch { json = null }
  const errorCode = String(
    (json && (json.error || json.code))
    || (res.headers && typeof res.headers.get === 'function' ? res.headers.get('x-amzn-errortype') : '')
    || '',
  )
  if (!res.ok) {
    if (/authorization_pending|slow_down|authorizationpending|slowdownexception/i.test(errorCode)) {
      return { status: 'pending', intervalMs: /slow_down|slowdownexception/i.test(errorCode) ? 10000 : undefined }
    }
    if (/expired_token|expiredtoken/i.test(errorCode)) return { status: 'expired' }
    if (/access_denied|accessdenied/i.test(errorCode)) throw httpError(400, 'AWS Kiro device login was denied', 'DEVICE')
    const detail = json && (json.error_description || json.message || json.error) || `HTTP ${res.status}`
    throw httpError(res.status, String(detail), 'DEVICE')
  }
  const accessToken = String((json && json.accessToken) || '')
  const refreshToken = String((json && json.refreshToken) || '')
  if (!accessToken || !refreshToken) throw httpError(502, 'AWS SSO token response is incomplete', 'DEVICE')
  const profileArn = await listProfiles(
    { accessToken, authType: 'sso', ssoRegion: region, serviceRegion: region },
    { ssoRegion: region, serviceRegion: region },
    impl,
  )
  const arnRegion = String(profileArn).split(':')[3] || ''
  return {
    status: 'authorized',
    blob: {
      accessToken,
      refreshToken,
      expiresAt: Date.now() + Math.max(0, Number(json.expiresIn) || 0) * 1000,
      tokenType: String(json.tokenType || 'Bearer'),
      clientId,
      clientSecret,
      authType: 'sso',
      ssoRegion: region,
      serviceRegion: isAwsRegion(arnRegion) ? arnRegion : region,
      ...(profileArn ? { profileArn } : {}),
      ...(session.startUrl ? { startUrl: String(session.startUrl) } : {}),
      ...(Number(session.clientSecretExpiresAt) > 0 ? { clientSecretExpiresAt: Number(session.clientSecretExpiresAt) } : {}),
      // #50: a device login always starts isolated. Re-reading a local Kiro
      // session requires the explicit per-account opt-in.
      localRecovery: false,
      label: 'AWS Kiro',
    },
  }
}

function nativeConfig(blob, cfg = {}) {
  const arnRegion = String(blob?.profileArn || '').split(':')[3] || ''
  const rawSsoRegion = String(blob?.ssoRegion || blob?.region || arnRegion || cfg.ssoRegion || 'us-east-1')
  const rawServiceRegion = String(blob?.serviceRegion || cfg.serviceRegion || rawSsoRegion)
  const invalidRegion = [rawSsoRegion, rawServiceRegion].some((value) => value && !isAwsRegion(value))
  const ssoRegion = isAwsRegion(rawSsoRegion) ? rawSsoRegion : 'us-east-1'
  const serviceRegion = isAwsRegion(rawServiceRegion) ? rawServiceRegion : ssoRegion
  const native = Boolean(
    blob?.profileArn ||
    blob?.authType === 'sso' ||
    (blob?.clientId && blob?.clientSecret && blob?.refreshToken),
  )
  return {
    native,
    ssoRegion,
    serviceRegion,
    invalidRegion,
    profileArn: String(blob?.profileArn || cfg.profileArn || ''),
  }
}

/** AWS SSO OIDC refresh; the OpenAI-compatible path has no refresh token. */
function refreshKiroToken(cfg, source, fetchImpl) {
  if (source.clientId && source.clientSecret) {
    return refreshKiroOidc({
      oidcRegion: source.ssoRegion || source.region || cfg.ssoRegion || 'us-east-1',
      clientId: source.clientId,
      clientSecret: source.clientSecret,
      refreshToken: source.refreshToken,
    }, fetchImpl)
  }
  return refreshKiroSocial({
    region: source.serviceRegion || source.ssoRegion || source.region || cfg.serviceRegion || 'us-east-1',
    refreshToken: source.refreshToken,
  }, fetchImpl)
}

const KIRO_PLACEHOLDER_EMAILS = new Set(['aws kiro user', 'aws kiro', 'aws kiro api key'])

function normalizedKiroEmail(value) {
  const email = String(value || '').trim().toLowerCase()
  return email && !KIRO_PLACEHOLDER_EMAILS.has(email) ? email : ''
}

/**
 * #50: local recovery must never silently replace the account behind a slot.
 * A profile ARN is the strongest identity; when it is unavailable, a real
 * email is accepted. Placeholder labels and missing identity require an
 * explicit import or a fresh device login.
 */
export function kiroRecoveryIdentityMatches(current, candidate) {
  const currentArn = String(current?.profileArn || '').trim()
  const candidateArn = String(candidate?.profileArn || '').trim()
  if (currentArn && candidateArn) return currentArn === candidateArn
  const currentEmail = normalizedKiroEmail(current?.email)
  const candidateEmail = normalizedKiroEmail(candidate?.email)
  return Boolean(currentEmail && candidateEmail && currentEmail === candidateEmail)
}

/**
 * Re-read only the Kiro CLI/IDE session after an auth failure. Returns null
 * when no distinct local session exists; throws when it belongs to someone
 * else so the slot keeps its current account.
 */
export async function recoverLocalKiroSession(blob, loadLocal = null) {
  let fresh = null
  try {
    const loader = loadLocal || (await import('../import-auth.js')).loadLocalCliBlob
    fresh = await loader('kiro')
  } catch {
    return null
  }
  if (!fresh?.refreshToken || fresh.refreshToken === blob.refreshToken) return null
  if (!kiroRecoveryIdentityMatches(blob, fresh)) {
    throw new KiroEventError(
      'KIRO_RECOVERY_IDENTITY',
      'Local Kiro credentials belong to a different AWS profile. Sign in again, or import that session into a separate account slot.',
      400,
    )
  }
  return fresh
}

export async function refresh(cfg = {}, blob = {}, fetchImpl = fetch, recoverLoader = null) {
  if (!blob || !blob.refreshToken) return blob
  const request = (source) => refreshKiroToken(cfg, source, fetchImpl)
  try {
    return { ...blob, ...(await request(blob)) }
  } catch (err) {
    const status = Number(err && err.status)
    if (status !== 400 && status !== 401) throw err
    // Device-login accounts stay isolated from local CLI sessions by default.
    if (blob.localRecovery !== true) {
      const relogin = new KiroEventError(
        'KIRO_RELOGIN_REQUIRED',
        'Kiro session expired. Sign in again, or enable local session recovery for this account.',
        status,
      )
      relogin.cause = err
      throw relogin
    }
    const fresh = await recoverLocalKiroSession(blob, recoverLoader)
    if (!fresh) throw err
    return { ...blob, ...fresh, ...(await request(fresh)) }
  }
}

export async function listProfiles(blob, cfg = {}, fetchImpl = fetch) {
  const target = nativeConfig(blob, cfg || {})
  const token = blob && (blob.accessToken || blob.access_token)
  if (!token || target.invalidRegion) return ''
  try {
    const impl = fetchImpl || fetch
    const res = await impl(`https://codewhisperer.${target.serviceRegion}.amazonaws.com`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/x-amz-json-1.0',
        Accept: 'application/json',
        'X-Amz-Target': 'AmazonCodeWhispererService.ListAvailableProfiles',
      },
      body: JSON.stringify({ maxResults: 10 }),
    })
    if (!res.ok) return ''
    const data = await res.json()
    const profiles = Array.isArray(data?.profiles) ? data.profiles : []
    const arnOf = (profile) => String(profile?.arn || profile?.profileArn || '')
    const match = profiles.find((profile) => arnOf(profile).split(':')[3] === target.serviceRegion) || profiles[0]
    return arnOf(match)
  } catch {
    return ''
  }
}

async function withProfileArn(blob, target, cfg, impl) {
  if (target.profileArn || !blob?.accessToken) return target.profileArn
  const arn = await listProfiles(blob, cfg, impl)
  if (arn) {
    target.profileArn = arn
    blob.profileArn = arn
  }
  return target.profileArn
}

function nativeUrls(target, managementPath, qPath, query) {
  const profile = target.profileArn ? `&profileArn=${encodeURIComponent(target.profileArn)}` : ''
  const suffix = `?${query}${profile}`
  return [
    `https://management.${target.serviceRegion}.kiro.dev/${managementPath}${suffix}`,
    `https://q.${target.serviceRegion}.amazonaws.com/${qPath}${suffix}`,
  ]
}

async function firstKiroJson(impl, urls, token) {
  for (const url of urls) {
    try {
      const res = await impl(url, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      })
      if (res.ok) return { json: await res.json(), url }
    } catch {
      continue
    }
  }
  return null
}

export async function listModels(blob, cfg, fetchImpl) {
  const target = nativeConfig(blob, cfg || {})
  if (target.native && blob?.accessToken && !target.invalidRegion) {
    const impl = fetchImpl || fetch
    await withProfileArn(blob, target, cfg || {}, impl)
    const found = await firstKiroJson(
      impl,
      nativeUrls(target, 'List-Available-Models', 'ListAvailableModels', 'origin=AI_EDITOR'),
      blob.accessToken,
    )
    if (found) {
      const models = parseKiroModels(found.json)
      if (models.length) return models
    }
  }
  return modelCatalog(id, cfg && cfg.models ? cfg.models : KIRO_MODELS)
}

export async function usage(blob, config, fetchImpl) {
  try {
    const impl = fetchImpl || fetch
    const token = blob && (blob.accessToken || blob.access_token)
    if (!token) return null
    const target = nativeConfig(blob, config || {})
    if (target.native && !target.invalidRegion) {
      await withProfileArn(blob, target, config || {}, impl)
      const found = await firstKiroJson(
        impl,
        nativeUrls(target, 'Get-Usage-Limits', 'getUsageLimits', 'origin=AI_EDITOR&resourceType=AGENTIC_REQUEST'),
        token,
      )
      const parsed = found && parseKiroUsage(found.json)
      if (parsed) {
        const snap = asUsageSnapshot(parsed.usedPercent)
        if (snap) {
          if (parsed.plan) snap.plan = parsed.plan
          if (parsed.resetAt) snap.resetAt = parsed.resetAt
          if (parsed.creditsAvailable != null) snap.creditsAvailable = parsed.creditsAvailable
        }
        return snap
      }
    }
    const res = await impl(`${(config && config.apiBase) || KIRO_API_BASE}/api/usage`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
    })
    if (!res.ok) return null
    const json = await readJson(res)
    if (json && json.usedPercent != null) {
      const snap = asUsageSnapshot(Math.round(json.usedPercent))
      if (snap) snap.plan = json.plan || 'Pro'
      return snap
    }
    return null
  } catch {
    return null
  }
}

export async function* streamOnce({ blob, options, fetchImpl, headers, config, signal }) {
  const impl = fetchImpl || fetch
  const token = blob && (blob.accessToken || blob.access_token)
  if (!token) throw new LlmError('AWS Kiro not authenticated', 'AUTH')

  const target = nativeConfig(blob, config || {})
  if (target.native && !(config && config.chatUrl)) {
    if (target.invalidRegion) throw new LlmError('AWS Kiro credential has an invalid AWS region', /** @type {any} */ ('VENDOR'))
    await withProfileArn(blob, target, config || {}, impl)
    const conversation = /** @type {any} */ (buildKiroConversation({
      messages: options.messages,
      model: options.model || 'claude-sonnet-5',
      system: options.system,
      conversationId: options.sessionId,
      profileArn: target.profileArn,
      tools: options.tools,
    }))
    const effort = options.reasoningEffort
      || (options.reasoning && options.reasoning.effort)
    const modelFields = {
      ...(options.temperature != null ? { temperature: options.temperature } : {}),
      ...(options.maxTokens != null ? { max_tokens: options.maxTokens } : {}),
      ...(effort && effort !== 'off' ? { output_config: { effort } } : {}),
    }
    if (Object.keys(modelFields).length) conversation.additionalModelRequestFields = modelFields
    const res = await impl(`https://q.${target.serviceRegion}.amazonaws.com/generateAssistantResponse`, {
      method: 'POST',
      headers: {
        'User-Agent': 'aws-sdk-js/1.0.27 ua/2.1 lang/js api/codewhispererstreaming#1.0.27 m/E KiroIDE',
        ...headers,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/x-amz-json-1.0',
        Accept: 'application/vnd.amazon.eventstream',
        'X-Amz-Target': 'AmazonCodeWhispererStreamingService.GenerateAssistantResponse',
        'X-Amzn-Kiro-Agent-Mode': 'vibe',
        'X-Amzn-Codewhisperer-Optout': 'true',
      },
      body: JSON.stringify(conversation),
      signal,
    })
    if (!res.ok) throw httpError(res.status, await readErrorBody(res))
    yield* streamKiroEvents(res.body)
    return
  }

  /** @type {Record<string, any>} */
  const body = {
    model: options.model || 'claude-sonnet-5',
    messages: openaiMessages(options),
    stream: true,
    ...(options.maxTokens != null ? { max_tokens: options.maxTokens } : {}),
    ...(options.temperature != null ? { temperature: options.temperature } : {}),
  }

  const tools = openaiTools(options)
  if (tools && tools.length) body.tools = tools

  const url = (config && config.chatUrl) || `${(config && config.apiBase) || KIRO_API_BASE}/v1/chat/completions`
  const res = await impl(url, {
    method: 'POST',
    headers: {
      ...headers,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'dsh-plugin-oauth-subs',
    },
    body: JSON.stringify(body),
    signal,
  })

  if (!res.ok) throw httpError(res.status, await readErrorBody(res))
  yield* openaiChatStream(res.body)
}
