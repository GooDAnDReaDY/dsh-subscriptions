import z from '@deepseek-ai/schemastery'
import { PROVIDERS } from './refs.js'

// Defensive polyfill for environments / runners with schemastery < 3.18.4
const proto = z?.Schema?.prototype || (typeof z?.number === "function" ? Object.getPrototypeOf(z.number()) : null)
if (proto && typeof proto.volatile !== "function") {
  proto.volatile = function volatile() {
    return typeof this.extra === "function" ? this.extra("volatile", true) : this
  }
}

export const Slot = z.object({
  provider: z.string().default('codex')
    .description('One of: codex, claude, grok, antigravity.'),
  index: z.number().default(1)
    .description('Account slot number. Credential ref is <PROVIDER>_OAUTH_<index>.'),
  label: z.string().default('')
    .description('Optional display label. Empty uses the account email after login.'),
  expiresAt: z.number().default(0)
    .description('#67 Optional subscription expiry timestamp (ms). When set and within expiryNotifyDays, the header chip shows the account and expiry date.'),
  proxyUrl: z.string().default('')
    .description('#88 Per-account proxy URL (http://, https://, socks5://). All requests for this account route through it. Empty = direct connection.'),
  proxyBypass: z.array(z.string()).default([])
    .description('#803 Hosts/domains that bypass the per-account proxy.'),
  independentEntry: z.boolean().default(false)
    .description('#796 Expose this account as separate picker model rows with no fallback.'),
  independentAlias: z.string().default('')
    .description('#796 Display alias for independent model rows. Binding stays by credential ref.'),
  maxConcurrency: z.number().min(1).default(undefined)
    .description('#555 Per-slot max concurrent requests before queuing. Defaults to 1 for subscription safety.'),
  monthlyCost: z.number().default(20)
    .description('#590 Optional monthly subscription cost in USD for analytics. Defaults to 20.'),
  maxQueueSize: z.number().default(0)
    .description('#592 Per-account queue depth before overflow. 0 = use the global maxQueueSize.'),
  vipOnly: z.boolean().default(false)
    .description('#175 Reserve this account for VIP requests only.'),
  tags: z.array(z.string()).default([])
    .description('#173 Tags used by tag-filtered rotation.'),
  weight: z.number().default(0)
    .description('#171 Weighted rotation priority. 0 = derive from isPro.'),
  isPro: z.boolean().default(false)
    .description('#171 Treat this account as Pro for weighted rotation.'),
  enabled: z.boolean().default(true)
    .description('#1223 Temporarily disable an account without deleting credentials. Disabled accounts are skipped for routing, probes, usage refresh and model refresh.'),
  poolEnabled: z.boolean().default(true)
    .description('#795 Include this account in automatic pool selection. false keeps it available for explicit/manual use only.'),
  isDefault: z.boolean().default(false)
    .description('#829 Mark this account as the provider default for direct/fallback routing.'),
  enabledFamilies: z.array(z.string()).default(undefined)
    .description('#1224 Evergreen model families this seat may use (e.g. claude-opus, gpt-5). Absent = every family.'),
  modelLimits: z.any().default({})
    .description('#1224 Per-account context/output overrides keyed by exact model id or family: { "gpt-5": { "contextWindow": 200000, "maxTokens": 32000 } }.'),
  poolModels: z.array(z.string()).default(undefined)
    .description('#795 Model allowlist for automatic pool selection. Absent = every model, empty = none, explicit list = only those ids.'),
  billingMeta: z.any().default({})
    .description('#1264 Subscription ROI metadata: monthlyCostUsd, currency, billingCycle, renewalDay, nextRenewalDate, autoRenew, notes.'),
})

export const defaultSlots = PROVIDERS.map((provider) => ({ provider, index: 1, label: '' }))

// Unwrap Volatile boxes before any caller reads a value. A volatile field holds a box
// rather than its value, and the Loader mutates those boxes in place.
export function plainConfig(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(plainConfig)
  if (typeof value.get === 'function') return plainConfig(value.get())
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plainConfig(v)]))
}

export const Config = z.object({
  cooldownMs: z.number().volatile().default(30 * 60 * 1000)
    .description('After RATE_LIMIT/QUOTA/429, skip that account for this many milliseconds.'),
  switchAtRemaining: z.number().volatile().default(0.01)
    .description('If remaining <= this (absolute or <1 fraction), treat as exhausted before request. 0 disables.'),
  refreshAheadMs: z.number().volatile().default(5 * 60 * 1000)
    .description('Background refresh when expiry within this many ms.'),
  refreshRetryMs: z.number().volatile().default(10 * 60 * 1000)
    .description('Do not retry background refresh more often than this after failure.'),
  probeIntervalMin: z.number().volatile().default(15)
    .description('Background health-check interval in minutes. 0 disables.'),
  notifyLimits: z.boolean().volatile().default(true)
    .description('Emit log notices when usage crosses 70/90/100% of a window.'),
  expiryNotifyDays: z.number().volatile().default(7)
    .description('#67 Warn in the header chip this many days before a subscription expiry (expiresAt). 0 disables.'),
  privacyMask: z.boolean().volatile().default(false)
    .description('#98 Hide personal data in the UI: emails show as j***n@example.com.'),
  experienceMode: z.union([z.const('simple'), z.const('balanced'), z.const('power')]).volatile().default('balanced')
    .description('#1103 Which policy groups the settings card presents first. A view over the same values: switching never changes or hides a stored setting.'),
  slots: z.array(Slot).volatile().default(defaultSlots)
    .description('Account slots. Secrets are not stored here; only the credential ref names.'),
  useWebCallback: z.boolean().volatile().default(false)
    .description('When on, redirect_uri is this Web UI origin + /dsh-subscriptions/oauth/callback. When off, the vendor CLI registered redirect is used and you paste the redirected URL.'),
  autoLoopback: z.boolean().volatile().default(true)
    .description('#89 When on and the vendor redirect_uri is a loopback address (codex :1455, grok :56121), a temporary local server catches the OAuth callback automatically - no paste needed. Paste fallback stays available.'),
  ollamaBaseUrl: z.string().volatile().default('http://127.0.0.1:11434')
    .description('#91 Local Ollama base URL. Served as the ollama provider in the native model picker when reachable.'),
  ollamaFallback: z.boolean().volatile().default(true)
    .description('#91 When every account of a provider is exhausted, continue the chat on local Ollama instead of failing.'),
  ollamaFallbackModel: z.string().volatile().default('')
    .description('#91 Ollama model used for the fallback (for example qwen2.5-coder). Empty = first model from /api/tags.'),
  hideDeprecatedModels: z.boolean().volatile().default(false)
    .description('#94 Hide test/preview/beta/legacy model ids from the native model picker.'),
  modelDisplayNames: z.array(z.object({ provider: z.string(), id: z.string(), name: z.string() })).volatile().default([])
    .description('#681 Per-model display names shown in the native model picker.'),
  hiddenModels: z.array(z.object({ provider: z.string(), id: z.string() })).volatile().default([])
    .description('#681 Per-model visibility switches for the native model picker.'),
  modelContextWindows: z.array(z.object({ provider: z.string(), id: z.string(), contextWindow: z.number() })).volatile().default([])
    .description('#681 Per-model context-window override.'),
  modelReasoningDefaults: z.array(z.object({ provider: z.string(), id: z.string(), effort: z.string() })).volatile().default([])
    .description('#681 Per-model default reasoning effort.'),
  modelPlans: z.array(z.object({ provider: z.string(), id: z.string(), minPlan: z.string(), plan: z.string() })).volatile().default([])
    .description('#690 Minimum subscription plan per model, shown in the picker metadata.'),
  codexClientId: z.string().volatile().default(''),
  codexVerbosity: z.string().volatile().default('')
    .description('#93 Response verbosity for Codex reasoning models: low, medium or high. Empty = protocol default.'),
  codexFastMode: z.boolean().volatile().default(false)
    .description('#92 Fast Mode for Codex: sends service_tier priority (1.5x speed billing tier) with every request.'),
  codexSubagentSpeed: z.string().volatile().default('standard')
    .description('#802 Default speed for subagents: standard or fast. Explicit child choice wins.'),
  composerQuota: z.string().volatile().default('off')
    .description('#84 Composer quota indicator mode: off, percent, bar or forecast (predictive runway from a sliding window).'),
  showSpeedToggle: z.boolean().volatile().default(false)
    .description('#974 Show the Codex Speed button in the composer toolbar; hiding it does not change the selected speed mode.'),
  showSubsPill: z.boolean().volatile().default(false)
    .description('#979 Show the SUBS subscription indicator in the chat header; hiding it keeps tracking, rotation and quotas active.'),
  showStarLink: z.boolean().volatile().default(true)
    .description('#1155 Show the GitHub Star shortcut in the settings card footer; hiding it only removes the link.'),
  composerQuotaDisplay: z.string().volatile().default('hidden')
    .description('#682 Status-bar quota scope: current (model provider) or hidden.'),
  sidebarQuotaDisplay: z.string().volatile().default('off')
    .description('#1030 Sidebar quota meter display: off, auto (when subscriptions connected) or always.'),
  quotaWidget: z.string().volatile().default('off')
    .description('#688 Quota widget placement: off, floating (draggable) or docked.'),
  quotaWidgetPosition: z.object({ right: z.number(), bottom: z.number() }).volatile()
    .default({ right: 16, bottom: 16 })
    .description('#711 Last floating quota widget position in CSS pixels.'),
  rateLimitWait: z.boolean().volatile().default(true)
    .description('#684 Report the disclosed reset to dsh-llm-retry instead of parking the account on a guess.'),
  rateLimitMaxWaitMs: z.number().volatile().default(21600000)
    .description('#684 Maximum reset wait reported to dsh-llm-retry (default 6h).'),
  codexRedirectUri: z.string().volatile().default(''),
  codexBaseUrl: z.string().volatile().default(''),
  codexClientVersion: z.string().volatile().default('')
    .description('Codex CLI identity version for /models catalog gating (e.g. 0.160.0). Empty uses npm/local/built-in resolution.'),
  codexWebSearch: z.boolean().volatile().default(true)
    .description('#815 Expose Codex subscription search as the host web_search provider. Off releases the seam.'),
  codexWebSearchModel: z.string().volatile().default('')
    .description('#815 #1058 Model used for Codex web-search turns. Empty lets the upstream choose its default model.'),
  claudeClientId: z.string().volatile().default(''),
  claudeRedirectUri: z.string().volatile().default(''),
  grokClientId: z.string().volatile().default(''),
  grokRedirectUri: z.string().volatile().default(''),
  grokBaseUrl: z.string().volatile().default(''),
  grokClientVersion: z.string().volatile().default('')
    .description('Grok CLI identity version header. Empty uses the built-in default.'),
  kiroSsoRegion: z.string().volatile().default('us-east-1')
    .description('AWS SSO OIDC region for Kiro device login (us-east-1 for Builder ID).'),
  kiroStartUrl: z.string().volatile().default('https://view.awsapps.com/start')
    .description('AWS access portal for Kiro device login. Use the IAM Identity Center start URL for enterprise accounts.'),
  antigravityClientId: z.string().volatile().default(''),
  antigravityClientSecret: z.string().role('secret').default('')
    .description('Google OAuth client secret for custom confidential clients or CLI tokens requiring secret refresh.'),
  antigravityRedirectUri: z.string().volatile().default(''),
  perplexityClientId: z.string().volatile().default(''),
  perplexityRedirectUri: z.string().volatile().default(''),
  jetbrainsClientId: z.string().volatile().default(''),
  jetbrainsRedirectUri: z.string().volatile().default(''),
  antigravityModels: z.array(z.any()).volatile().default([])
    .description('Custom model catalog for Antigravity.'),
  codexOriginator: z.string().volatile().default('')
    .description('Originator header for Codex API requests (e.g. codex_cli_rs).'),
  codexSystemPrefix: z.string().volatile().default('')
    .description('System prompt prefix for Codex.'),
  codexModels: z.array(z.any()).volatile().default([])
    .description('Custom model catalog for Codex.'),
  claudeSystemPrefix: z.string().volatile().default('')
    .description('System prompt prefix for Claude.'),
  copilotMode: z.string().volatile().default('auto')
    .description('#508 Execution mode for GitHub Copilot: auto (prefer CLI if available), cli (require copilot CLI), or web (direct web/OAuth API).'),
  copilotCliPath: z.string().volatile().default('')
    .description('#508 Custom binary path for copilot-cli (empty detects in PATH and ~/.npm-global).'),
  claudeCcVersion: z.string().volatile().default('')
    .description('Claude Code version header for billing attribution (default: 2.1.325).'),
  claudeModels: z.array(z.any()).volatile().default([])
    .description('Custom model catalog for Claude.'),
  grokModels: z.array(z.any()).volatile().default([])
    .description('Custom model catalog for Grok.'),
  cascadingFallback: z.boolean().volatile().default(false)
    .description('#349 Opt-in cross-vendor fallback when all accounts of a provider are exhausted or rate limited.'),
  cascadingFallbackOrder: z.array(z.string()).volatile().default(PROVIDERS)
    .description('Configurable global priority sequence for cross-vendor fallback.'),
  fallbackCompaction: z.any().volatile().default({
    enabled: false,
    keepRecentTurns: 6,
    maxToolResultChars: 1500,
    dropOldMedia: true,
    safetyMarginPct: 10,
  })
    .description('#1266 Opt-in deterministic context compaction when a cascade fallback lands on a smaller context window.'),
  modelAccountRules: z.array(z.object({ provider: z.string(), pattern: z.string(), account: z.string() })).volatile().default([])
    .description('#788 Per-provider model glob rules. First match wins; account may be a ref, label or index.'),
  routingPresets: z.array(z.any()).volatile().default([])
    .description('#1045 Named routing presets: model + reasoning effort + account rule + fallback chain, applied per session.'),
  scheduleRules: z.array(z.any()).volatile().default([])
    .description('#1046 Time-of-day account windows: { provider | account, from, to, days, tzOffsetMinutes }; outside the window the account is skipped.'),
  proxyPool: z.array(z.any()).volatile().default([])
    .description('#1050 Fallback proxy pool used when an account has no proxyUrl. Entries may be proxy URLs or { url, country, region, stickyGroup } objects; dead entries get an increasing cooldown.'),
  proxyPoolCooldownMs: z.number().volatile().default(60000)
    .description('#1050 Base cooldown for a failing pool proxy (multiplied by consecutive failures, capped at 8x).'),
  observability: z.object({
    prometheus: z.object({ includeAccountLabels: z.boolean().default(false) }).default({ includeAccountLabels: false }),
    otlp: z.object({
      enabled: z.boolean().default(false),
      endpoint: z.string().default('http://127.0.0.1:4318/v1/traces'),
      serviceName: z.string().default('dsh-subscriptions'),
      sampleRate: z.number().default(1),
      batchSize: z.number().default(50),
      flushIntervalMs: z.number().default(5000),
      headersEnv: z.string().default(''),
      timeoutMs: z.number().default(5000),
    }).default({}),
  }).volatile().default({
    prometheus: { includeAccountLabels: false },
    otlp: {
      enabled: false,
      endpoint: 'http://127.0.0.1:4318/v1/traces',
      serviceName: 'dsh-subscriptions',
      sampleRate: 1,
      batchSize: 50,
      flushIntervalMs: 5000,
      headersEnv: '',
      timeoutMs: 5000,
    },
  })
    .description('#1270 OpenTelemetry OTLP HTTP trace export and Prometheus cardinality controls.'),
  localGateway: z.object({
    enabled: z.boolean().default(false),
    host: z.string().default('127.0.0.1'),
    port: z.number().default(3091),
    requireAuth: z.boolean().default(true),
    defaultPreset: z.string().default('balanced'),
    maxConcurrentRequests: z.number().default(8),
    allowNonLoopback: z.boolean().default(false),
    tokens: z.array(z.any()).default([]),
  }).volatile().default({
    enabled: false,
    host: '127.0.0.1',
    port: 3091,
    requireAuth: true,
    defaultPreset: 'balanced',
    maxConcurrentRequests: 8,
    allowNonLoopback: false,
    tokens: [],
  })
    .description('#1258 Local OpenAI/Anthropic-compatible HTTP gateway exposing the subscription pool to external CLI and IDE clients.'),
  roiAdvisor: z.object({
    enabled: z.boolean().default(true),
    remindDaysBeforeRenewal: z.number().default(3),
    idleThresholdDays: z.number().default(14),
    lowRoiThreshold: z.number().default(0.5),
  }).volatile().default({
    enabled: true,
    remindDaysBeforeRenewal: 3,
    idleThresholdDays: 14,
    lowRoiThreshold: 0.5,
  })
    .description('#1264 Subscription ROI and renewal advisor: price/cycle metadata, ROI multiplier per billing period and one-shot renewal reminders.'),
  proxyGeoSafeFailover: z.object({
    enabled: z.boolean().default(false),
    strictGeoMatch: z.boolean().default(true),
    proxyQuarantineMs: z.number().default(1800000),
    maxProxyRetriesPerRequest: z.number().default(2),
  }).volatile().default({
    enabled: false,
    strictGeoMatch: true,
    proxyQuarantineMs: 1800000,
    maxProxyRetriesPerRequest: 2,
  })
    .description('#1272 Geo-safe proxy failover: quarantine a blocked exit IP per vendor and switch to a healthy proxy in the same country/region.'),
  federation: z.object({
    enabled: z.boolean().default(false),
    transport: z.string().default('http'),
    sharedSecretEnv: z.string().default('DSH_SUBS_FEDERATION_SECRET'),
    peers: z.array(z.any()).default([]),
    syncIntervalMs: z.number().default(10000),
    leaseTtlMs: z.number().default(60000),
    filePath: z.string().default(''),
  }).volatile().default({
    enabled: false,
    transport: 'http',
    sharedSecretEnv: 'DSH_SUBS_FEDERATION_SECRET',
    peers: [],
    syncIntervalMs: 10000,
    leaseTtlMs: 60000,
    filePath: '',
  })
    .description('#1261 Peer state federation: HMAC-authenticated lease, cooldown, quarantine and quota-delta sync between trusted DSH instances.'),
  tiers: z.array(z.any()).volatile().default([])
    .description('#817 Named picker tiers: { id, name, members: [accountRef] }. No cross-tier fallback.'),
  modelOverrides: z.any().volatile().default({})
    .description('#807 Per-model editor overrides: display name, hidden, context window, default reasoning effort.'),
  rotationStrategy: z.string().volatile().default('round-robin')
    .description('Load balancing strategy among available accounts: round-robin (balanced), least-loaded (fair-share quota), quota-aware (urgent quota first), or priority (sequential).'),
  quotaLanes: z.object({
    enabled: z.boolean().default(false),
    reserveForInteractivePct: z.number().default(30),
    agingMs: z.number().default(30000),
    agingBoost: z.number().default(1000),
    queueTimeoutMs: z.number().default(0),
    lanes: z.any().default({
      interactive: { priority: 100, maxSharePct: 100, onExhausted: 'reject', downgradeTarget: '' },
      subagent: { priority: 50, maxSharePct: 70, onExhausted: 'downgrade', downgradeTarget: '' },
      background: { priority: 10, maxSharePct: 40, onExhausted: 'downgrade', downgradeTarget: '' },
    }),
  }).volatile().default({
    enabled: false,
    reserveForInteractivePct: 30,
    agingMs: 30000,
    agingBoost: 1000,
    queueTimeoutMs: 0,
    lanes: {
      interactive: { priority: 100, maxSharePct: 100, onExhausted: 'reject', downgradeTarget: '' },
      subagent: { priority: 50, maxSharePct: 70, onExhausted: 'downgrade', downgradeTarget: '' },
      background: { priority: 10, maxSharePct: 40, onExhausted: 'downgrade', downgradeTarget: '' },
    },
  })
    .description('#1260 Priority lanes and quota reservation: interactive traffic keeps a reserved share; subagent and background/cron lanes downgrade, queue or reject when the account window falls below their reserve floor.'),
  prefixAffinity: z.object({
    enabled: z.boolean().default(true),
    minPrefixTokens: z.number().default(1024),
    maxEntries: z.number().default(500),
    ttlByVendorMs: z.any().default({ claude: 300000, codex: 300000, antigravity: 300000 }),
    allowBreakOnQueueDepth: z.number().default(3),
  }).volatile().default({
    enabled: true,
    minPrefixTokens: 1024,
    maxEntries: 500,
    ttlByVendorMs: { claude: 300000, codex: 300000, antigravity: 300000 },
    allowBreakOnQueueDepth: 3,
  })
    .description('#1259 Soft prefix-aware sticky routing: hash the immutable system+tools+first messages prefix and keep it on a warm account within the vendor cache TTL.'),
  responseCache: z.object({
    enabled: z.boolean().default(false),
    maxTemperature: z.number().default(0),
    ttlMs: z.number().default(3600000),
    maxEntries: z.number().default(500),
    maxSizeMb: z.number().default(50),
    encryptAtRest: z.boolean().default(true),
    allowStreamingReplay: z.boolean().default(true),
  }).volatile().default({
    enabled: false,
    maxTemperature: 0,
    ttlMs: 3600000,
    maxEntries: 500,
    maxSizeMb: 50,
    encryptAtRest: true,
    allowStreamingReplay: true,
  })
    .description('#1265 Opt-in local response cache for deterministic temperature=0 requests. Entries are disk-backed, TTL/LRU bounded and optionally encrypted.'),
  taskRouting: z.union([z.const('off'), z.const('warn'), z.const('strict')]).volatile().default('off')
    .description('#1191 Filter accounts by request capabilities: off, warn (filter when compatible accounts exist) or strict (fail when none do).'),
  smartEscalation: z.object({
    enabled: z.boolean().default(false),
    pairs: z.array(z.object({ from: z.string(), to: z.string() })).default([]),
    escalateOnMalformedToolCall: z.boolean().default(true),
    escalateOnToolLoopCount: z.number().default(2),
    stickTurns: z.number().default(2),
    maxEscalationsPerSession: z.number().default(5),
  }).volatile().default({
    enabled: false,
    pairs: [],
    escalateOnMalformedToolCall: true,
    escalateOnToolLoopCount: 2,
    stickTurns: 2,
    maxEscalationsPerSession: 5,
  })
    .description('#1269 Opt-in two-step model escalation: start on the paired economy model and move one step up to the flagship only after a malformed/empty/truncated turn or a repeated identical tool call.'),
  hedging: z.object({
    enabled: z.boolean().default(false),
    onlyInSpeedMode: z.boolean().default(true),
    hedgeAfterMs: z.number().default(4000),
    maxHedgesPerRequest: z.number().default(1),
    maxBudgetPctUsed: z.number().default(80),
    skipIfContextTokensOver: z.number().default(32000),
  }).volatile().default({
    enabled: false,
    onlyInSpeedMode: true,
    hedgeAfterMs: 4000,
    maxHedgesPerRequest: 1,
    maxBudgetPctUsed: 80,
    skipIfContextTokensOver: 32000,
  })
    .description('#1263 Opt-in hedged requests: if the primary account has not produced a first meaningful chunk within hedgeAfterMs, race one duplicate attempt on a second healthy account.'),
  modelEquivalents: z.any().volatile().default({})
    .description('#1192 Explicit model fallback graph: { "source-model": { "target-provider": "target-model" } }.'),
  budgets: z.any().volatile().default({})
    .description('#1193 Per-provider budgets: { "provider": { dailyTokens, dailyCost, sessionTokens, sessionCost } }; 0 disables a limit.'),
  poolEnabled: z.boolean().volatile().default(true)
    .description('#830 Master switch for automatic account rotation. Off routes only to the provider default account and never silently falls back.'),
  namespacedRoutes: z.boolean().volatile().default(false)
    .description('Register subscriptions-<vendor> routes instead of the bare vendor ids, so this plugin and another subscription plugin can serve models side by side.'),
  accountRoutes: z.boolean().volatile().default(false)
    .description('#1224 Isolate each enabled account behind its own route: the first seat keeps <vendor>, additional seats use <vendor>-account-<index>. Requests on an isolated route are pinned with onlyRef.'),
  warmupAt: z.string().volatile().default('')
    .description('Daily warm-up time in the host local wall-clock timezone (HH:MM). Across DST changes the next run follows the new local offset. Empty disables it.'),
  mediaPoolEnabled: z.boolean().volatile().default(true)
    .description('#830 Separate switch for the image/video account pool.'),
  enableSoftFailureSentinel: z.boolean().volatile().default(true)
    .description('Intercept HTTP 200 soft-failure capacity apologies and automatically cascade to next healthy account.'),
  // #1268: passive detector for HTTP-200 degradation (malformed tool calls,
  // empty replies, truncation, tokens/sec collapse). The score is a soft
  // rotation multiplier; it never hard-blocks an account.
  qualitySentinel: z.object({
    enabled: z.boolean().default(true),
    windowSize: z.number().min(3).max(200).default(30),
    minSamples: z.number().min(1).default(5),
    degradedScoreThreshold: z.number().min(0.01).max(0.99).default(0.7),
    tpsDropFactor: z.number().min(0.01).max(1).default(0.35),
    penaltyWeight: z.number().min(0).max(1).default(0.25),
  }).volatile().default({
    enabled: true,
    windowSize: 30,
    minSamples: 5,
    degradedScoreThreshold: 0.7,
    tpsDropFactor: 0.35,
    penaltyWeight: 0.25,
  })
    .description('#1268 Passive Quality Sentinel: rolling per-account quality score used as a soft rotation multiplier.'),
  // #1267: RAM-only ring buffer of failed/anomalous exchanges for bug reports.
  diagnostics: z.object({
    flightRecorder: z.object({
      enabled: z.boolean().default(true),
      mode: z.union([z.const('shape-only'), z.const('redacted-full')]).default('shape-only'),
      maxEntries: z.number().min(1).max(500).default(50),
      maxBodyBytes: z.number().min(256).max(1024 * 1024).default(16384),
    }).default({
      enabled: true,
      mode: 'shape-only',
      maxEntries: 50,
      maxBodyBytes: 16384,
    }),
  }).volatile().default({
    flightRecorder: {
      enabled: true,
      mode: 'shape-only',
      maxEntries: 50,
      maxBodyBytes: 16384,
    },
  })
    .description('#1267 Flight Recorder: in-memory, sanitized capture of the last failed exchanges; shape-only by default.'),
  cascadingChain: z.any().volatile().default({})
    .description('#349 Custom cross-vendor fallback chains (e.g. { claude: ["copilot", "cursor"] }).'),
  weeklyDigest: z.boolean().volatile().default(false)
    .description('#1179 Send the seven-day value report to webhookUrl every seven days. Off by default.'),
  webhookUrl: z.string().volatile().default('')
    .description('#351 External webhook URL to receive quota and session alerts (JSON POST).'),
  webhookSecret: z.string().role('secret').volatile().default('')
    .description('#720 HMAC-SHA256 secret used to sign webhook payloads.'),
  webhookAllowPrivate: z.boolean().volatile().default(false)
    .description('#729 Allow webhook URLs that resolve to private or loopback hosts.'),
  webhookFormat: z.string().volatile().default('native')
    .description('#751 Webhook payload format: native or notify (dsh-plugin-notify compatible).'),
  digestIntervalHours: z.number().volatile().default(0)
    .description('#720 Send an alert digest every N hours (0 disables digests).'),
  alertThresholds: z.array(z.number()).volatile().default([80, 90, 95])
    .description('#351 Quota usage percentage thresholds for firing alerts.'),
  enableToasts: z.boolean().volatile().default(true)
    .description('#510 In-app toast alerts for quarantine and quota threshold events.'),
  autoPacing: z.boolean().volatile().default(true)
    .description('#352 Predictive burn-rate load balancing between accounts.'),
  promptCacheTtlMinutes: z.number().volatile().default(5)
    .description('#810 Prompt-cache affinity TTL for session scoring. 0 disables cache affinity.'),
  proactiveGuard: z.boolean().volatile().default(false)
    .description('#792 Block an account before a request when its remaining quota is at the configured floor.'),
  proactiveMinRemaining: z.number().volatile().default(1)
    .description('#792 Remaining-quota floor used by the proactive guard.'),
  selfHealIntervalMin: z.number().volatile().default(0)
    .description('#792 Probe cooling accounts and release their cooldown on success. 0 disables.'),
  connectAttemptTimeoutMs: z.number().volatile().default(1500)
    .description('#820 Per-address connect timeout floor for plugin network calls; larger values are preserved.'),
  drainBeforeReset: z.boolean().volatile().default(false)
    .description('#485 Prioritize accounts with closest reset window to burn expiring quota first.'),
  drainSafetyPercent: z.number().volatile().default(5)
    .description('#485 Safety margin percent: avoid draining accounts below this threshold when alternatives exist.'),
  enableQueue: z.boolean().volatile().default(true)
    .description('#518 Bounded concurrency queue to prevent bursts of 429 errors.'),
  accountMaxConcurrency: z.number().min(1).volatile().default(1)
    .description('#518 #555 Default max concurrent requests per account before queuing (1 for OAuth subscription safety).'),
  maxQueueSize: z.number().volatile().default(20)
    .description('#518 Max requests waiting in queue before reject.'),
  queueTimeoutMs: z.number().volatile().default(30000)
    .description('#518 Max queue wait time in ms before timeout.'),
  leaseEnabled: z.boolean().volatile().default(true)
    .description('#1039 Claim accounts across processes/machines so two DSH instances never spend the same quota window.'),
  leaseTtlMs: z.number().volatile().default(60000)
    .description('#1039 Lease lifetime in ms; a crashed holder frees its accounts after this window.'),
  leaseDir: z.string().volatile().default('')
    .description('#1039 Lease directory override; empty means $DSH_HOME/subscriptions/leases.'),
  masterKey: z.string().role('secret').default('')
    .description('#550 Optional master passphrase for encrypting OAuth credentials at rest (defaults to DSH_SUBSCRIPTIONS_MASTER_KEY env).'),
  vaultSyncEnabled: z.boolean().volatile().default(false)
    .description('#562 Enable automated encrypted vault sync to remote storage.'),
  vaultSyncAllowPrivate: z.boolean().volatile().default(false)
    .description('#888 Allow vault sync endpoints to point to private/loopback hosts.'),
  vaultSyncBackend: z.string().volatile().default('webdav')
    .description('#562 Remote storage backend: webdav, gist, or s3.'),
  vaultSyncPassphrase: z.string().role('secret').default('')
    .description('#562 Passphrase used to encrypt/decrypt the remote vault archive.'),
  vaultDeviceId: z.string().volatile().default('')
    .description('#749 Stable per-device vault id. Empty derives one from the host.'),
  vaultDeviceLabel: z.string().volatile().default('')
    .description('#749 Human-readable device label for vault metadata.'),
  vaultPerDeviceKeys: z.boolean().volatile().default(true)
    .description('#749 Derive a per-device passphrase and remote object; legacy shared vault stays readable.'),
  vaultSyncProviders: z.array(z.string()).volatile().default([])
    .description('#691 Optional provider allowlist for selective vault sync. Empty means all providers.'),
  vaultSyncIntervalHours: z.number().volatile().default(24)
    .description('#562 Automated periodic sync interval in hours (0 disables periodic pull).'),
  vaultSyncTimeoutMs: z.number().volatile().default(30000)
    .description('#884 Timeout for each vault sync network request and response read.'),
  vaultSyncAutoPush: z.boolean().volatile().default(true)
    .description('#562 Automatically push encrypted vault after successful OAuth login/refresh.'),
  vaultSyncWebdavUrl: z.string().volatile().default('')
    .description('#562 WebDAV target URL.'),
  vaultSyncWebdavUsername: z.string().volatile().default('')
    .description('#562 WebDAV username.'),
  vaultSyncWebdavPassword: z.string().role('secret').default('')
    .description('#562 WebDAV password or app token.'),
  vaultSyncGistId: z.string().volatile().default('')
    .description('#562 GitHub or Gitea Gist ID.'),
  vaultSyncGistToken: z.string().role('secret').default('')
    .description('#562 Personal access token with gist permission.'),
  vaultSyncGistBaseUrl: z.string().volatile().default('https://api.github.com')
    .description('#562 Gist API base URL.'),
  vaultSyncS3Endpoint: z.string().volatile().default('')
    .description('#562 S3 endpoint URL.'),
  vaultSyncS3Bucket: z.string().volatile().default('')
    .description('#562 S3 bucket name.'),
  vaultSyncS3Key: z.string().volatile().default('dsh-subscriptions-vault.enc')
    .description('#562 S3 object key.'),
  vaultSyncS3Region: z.string().volatile().default('us-east-1')
    .description('#562 S3 region.'),
  vaultSyncS3AccessKey: z.string().volatile().default('')
    .description('#562 S3 Access Key ID.'),
  vaultSyncS3SecretKey: z.string().role('secret').default('')
    .description('#562 S3 Secret Access Key.'),
  customVendors: z.array(z.any()).volatile().default([])
    .description('Declarative providers, no code required. Use protocol: chat for a static OpenAI-compatible endpoint (baseUrl + token); omit it for an OAuth Responses-API profile (authUrl/tokenUrl/clientId). See README.'),
  providerPacks: z.array(z.any()).volatile().default([])
    .description('#694 Data-only vendor packs registered through the provider SDK.'),
  nativeTools: z.boolean().volatile().default(false)
    .description('#18 Opt-in subscription-native image/x/web/video tools. Off by default because these names shadow builtin tools; enable only when the host does not provide them.'),
  toolPolicies: z.any().volatile().default({})
    .description('#809 Per-provider tool policy map: { provider: { web, image, video, search, tools } }.'),
})

const CREDENTIAL_FIELDS = ["apiKey", "token", "secret", "clientSecret"]

// #1005: safely redact password from proxy URL regardless of Unicode, spaces or percent-encoding.
function maskProxyUrl(proxyUrl) {
  if (typeof proxyUrl !== "string" || !proxyUrl) return proxyUrl
  const protoIdx = proxyUrl.indexOf("://")
  if (protoIdx === -1) return proxyUrl
  const prefix = proxyUrl.slice(0, protoIdx + 3)
  const remainder = proxyUrl.slice(protoIdx + 3)
  const slashIdx = remainder.search(/[/?#]/)
  const authority = slashIdx === -1 ? remainder : remainder.slice(0, slashIdx)
  const tail = slashIdx === -1 ? "" : remainder.slice(slashIdx)
  const atIdx = authority.lastIndexOf("@")
  if (atIdx === -1) return proxyUrl
  const userinfo = authority.slice(0, atIdx)
  const hostport = authority.slice(atIdx + 1)
  const colonIdx = userinfo.indexOf(":")
  if (colonIdx === -1) return proxyUrl
  const user = userinfo.slice(0, colonIdx)
  return `${prefix}${user}:••••••@${hostport}${tail}`
}

// #940: extend sensitive header detection to include Cookie, Set-Cookie, and Proxy-Authorization.
function isSensitiveHeader(name) {
  const lower = String(name || "").toLowerCase()
  return (
    lower === "authorization" ||
    lower === "proxy-authorization" ||
    lower === "cookie" ||
    lower === "set-cookie" ||
    lower.includes("auth") ||
    lower.includes("key") ||
    lower.includes("token") ||
    lower.includes("secret") ||
    lower.includes("cookie") ||
    lower.includes("password")
  )
}

/** Mask credentials inside a declarative vendor/pack shape. */
function redactCredentialShape(entry) {
  if (!entry || typeof entry !== "object") return entry
  const copy = { ...entry }
  for (const field of CREDENTIAL_FIELDS) {
    if (copy[field]) copy[field] = "••••••"
  }
  if (copy.headers && typeof copy.headers === "object") {
    const headers = { ...copy.headers }
    for (const key of Object.keys(headers)) {
      if (isSensitiveHeader(key)) headers[key] = "••••••"
    }
    copy.headers = headers
  }
  return copy
}

/** Put the real values back after a masked round-trip. */
function restoreCredentialShape(entry, existingList) {
  if (!entry || typeof entry !== "object") return entry
  const match = (Array.isArray(existingList) ? existingList : []).find((item) => item && entry.id && item.id === entry.id)
  if (!match) return entry
  const copy = { ...entry }
  for (const field of CREDENTIAL_FIELDS) {
    if (typeof copy[field] === "string" && copy[field].includes("••••")) copy[field] = match[field] || ""
  }
  if (copy.headers && typeof copy.headers === "object" && match.headers && typeof match.headers === "object") {
    const headers = { ...copy.headers }
    for (const key of Object.keys(headers)) {
      if (typeof headers[key] === "string" && headers[key].includes("••••")) headers[key] = match.headers[key] || ""
    }
    copy.headers = headers
  }
  return copy
}

export function publicConfig(cfg) {
  if (!cfg || typeof cfg !== "object") return cfg
  const clone = { ...cfg }
  // #242, #252: redact secret fields before exposing config via GET /config.
  for (const key of Object.keys(clone)) {
    if (key.endsWith("ClientSecret") || key.endsWith("Secret") || key.endsWith("SecretKey") || key.endsWith("Password") || key.endsWith("Token") || key.endsWith("Passphrase") || key === "masterKey") {
      clone[key] = clone[key] ? "••••••" : ""
    }
  }

  // Redact credentials in slots (proxyUrl with user:pass)
  // #1005: safe mask for Unicode, spaces, and percent-encoded passwords.
  if (Array.isArray(clone.slots)) {
    clone.slots = clone.slots.map((s) => {
      if (!s || typeof s !== "object" || !s.proxyUrl) return s
      return { ...s, proxyUrl: maskProxyUrl(s.proxyUrl) }
    })
  }

  // #940: packs carry static credentials in the same fields as custom vendors.
  // Reuse the identical scrub so GET /config never returns them in cleartext.
  if (Array.isArray(clone.providerPacks)) {
    clone.providerPacks = clone.providerPacks.map((pack) => redactCredentialShape(pack))
  }

  // #940: Redact credentials in customVendors (apiKey, token, secret, sensitive headers)
  if (Array.isArray(clone.customVendors)) {
    clone.customVendors = clone.customVendors.map((cv) => redactCredentialShape(cv))
  }

  return clone
}

export function restoreMaskedSecrets(incoming, existing) {
  if (!incoming || typeof incoming !== "object") return incoming
  if (!existing || typeof existing !== "object") return incoming

  const out = { ...incoming }

  for (const key of Object.keys(out)) {
    if ((key.endsWith("ClientSecret") || key.endsWith("Secret") || key.endsWith("SecretKey") || key.endsWith("Password") || key.endsWith("Token") || key.endsWith("Passphrase") || key === "masterKey") && typeof out[key] === "string") {
      if (out[key].includes("••••")) {
        out[key] = existing[key] || ""
      }
    }
  }

  if (Array.isArray(out.slots) && Array.isArray(existing.slots)) {
    out.slots = out.slots.map((s) => {
      if (!s || typeof s !== "object" || typeof s.proxyUrl !== "string" || !s.proxyUrl.includes("••••")) return s
      const match = existing.slots.find((e) => e && e.provider === s.provider && Number(e.index) === Number(s.index))
      if (match && match.proxyUrl) {
        return { ...s, proxyUrl: match.proxyUrl }
      }
      return s
    })
  }

  if (Array.isArray(out.providerPacks) && Array.isArray(existing.providerPacks)) {
    out.providerPacks = out.providerPacks.map((pack) => restoreCredentialShape(pack, existing.providerPacks))
  }

  if (Array.isArray(out.customVendors) && Array.isArray(existing.customVendors)) {
    out.customVendors = out.customVendors.map((cv) => {
      if (!cv || typeof cv !== "object") return cv
      const match = existing.customVendors.find((e) => e && e.id === cv.id)
      if (!match) return cv
      const copy = { ...cv }
      for (const f of ["apiKey", "token", "secret", "clientSecret"]) {
        if (typeof copy[f] === "string" && copy[f].includes("••••")) {
          copy[f] = match[f] || ""
        }
      }
      if (copy.headers && typeof copy.headers === "object" && match.headers && typeof match.headers === "object") {
        const h = { ...copy.headers }
        for (const hk of Object.keys(h)) {
          if (typeof h[hk] === "string" && h[hk].includes("••••")) {
            h[hk] = match.headers[hk] || ""
          }
        }
        copy.headers = h
      }
      return copy
    })
  }

  return out
}

export function revisionOf(settingsApi) {
  return settingsApi && typeof settingsApi.revision === 'function' ? settingsApi.revision() : undefined
}
