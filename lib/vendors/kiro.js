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
  }
}

export function authorizeUrl() {
  // Kiro has no generic browser OAuth endpoint: it uses AWS SSO OIDC/device
  // flow or the local Kiro IDE / kiro-cli session. Returning the bare portal
  // URL sent users to a dead page, so fail with the actionable path instead.
  throw new Error('AWS Kiro uses local SSO session import; open Import local session instead of browser OAuth.')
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

export async function refresh(cfg = {}, blob = {}, fetchImpl = fetch) {
  if (!blob || !blob.refreshToken) return blob
  const request = (source) => refreshKiroToken(cfg, source, fetchImpl)
  try {
    return { ...blob, ...(await request(blob)) }
  } catch (err) {
    // #1221: a Kiro IDE / kiro-cli re-login rotates the token and invalidates
    // this refresh token. Re-read local credentials once so the slot heals.
    const status = Number(err && err.status)
    if (status !== 400 && status !== 401) throw err
    let fresh = null
    try {
      const { loadLocalCliBlob } = await import('../import-auth.js')
      fresh = await loadLocalCliBlob('kiro')
    } catch {
      throw err
    }
    if (!fresh?.refreshToken || fresh.refreshToken === blob.refreshToken) throw err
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
    if (target.invalidRegion) throw new LlmError('AWS Kiro credential has an invalid AWS region', 'VENDOR')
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
