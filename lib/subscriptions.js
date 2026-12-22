import { ignoreError } from './catch-log.js'
import { readErrorBody } from './wire.js'
import { isProvider } from "./refs.js"
import { pickAccountWithTrace, markCooldown, isSwitchableError, modelFamily } from "./rotate.js"
import { quotaSnapshot } from "./ratelimit.js"
import { pickFetch } from "./proxy.js"
import { fetchWithTimeout } from "./http.js"
import { readTextLimited } from './http-json.js'
import { leaseStoreFor } from './account-lease.js'
import { providerBreaker } from './provider-breaker.js'

// ponytail: allowlist per provider — add path to extend without touching request logic
const OPENAI_COMPAT = [
  "/models",
  "/v1/models",
  "/chat/completions",
  "/v1/chat/completions",
  "/responses",
  "/v1/responses",
  "/images/generations",
  "/v1/images/generations",
]

export const ALLOWLIST = {
  codex: ["/responses", "/models", "/images/generations", "/backend-api/codex/responses", "/backend-api/codex/models", "/backend-api/codex/images/generations"],
  claude: ["/v1/messages", "/api/oauth/profile", "/api/oauth/usage", "/v1/models"],
  grok: ["/v1/models", "/responses", "/v1/responses", "/v1/billing", "/v1/chat/completions", "/images/generations", "/v1/images/generations", "/v1/videos"],
  antigravity: ["/v1/models", "/v1/generateContent", "/v1/streamGenerateContent", "/v1/loadCodeAssist", "/v1/fetchAvailableModels", "/v1/countTokens", "/v1/internal:loadCodeAssist"],
  kimi: OPENAI_COMPAT,
  glm: [...OPENAI_COMPAT, "/api/paas/v4/chat/completions", "/api/paas/v4/models"],
  cursor: OPENAI_COMPAT,
  kiro: OPENAI_COMPAT,
  copilot: OPENAI_COMPAT,
  qwen: [...OPENAI_COMPAT, "/compatible-mode/v1/chat/completions", "/compatible-mode/v1/models"],
  ernie: [...OPENAI_COMPAT, "/rpc/2.0/ai_custom/v1/wenxinworkshop/chat", "/oauth/2.0/token"],
  spark: OPENAI_COMPAT,
  jetbrains: OPENAI_COMPAT,
  perplexity: [...OPENAI_COMPAT, "/api/v1/user/profile", "/api/v1/user/usage"],
  replit: [...OPENAI_COMPAT, "/api/v1/ai"],
  cody: OPENAI_COMPAT,
}

export function isAllowed(provider, path) {
  if (!isProvider(provider)) return false
  const list = ALLOWLIST[provider] || OPENAI_COMPAT
  let p = String(path || "")
  // strip query and hash
  p = p.split("?")[0].split("#")[0]
  if (p.startsWith("//")) return false
  try {
    if (p.startsWith("http://") || p.startsWith("https://")) {
      p = new URL(p).pathname
    } else {
      p = new URL(p.startsWith("/") ? p : "/" + p, "http://localhost").pathname
    }
  } catch {
    return false
  }
  if (!p.startsWith("/")) p = "/" + p
  for (const allowed of list) {
    const a = allowed.split("?")[0]
    if (p === a) return true
    if (p.startsWith(a + "/")) return true
    if (p.startsWith(a + "?")) return true
  }
  return false
}

function baseFor(provider, cfg) {
  if (provider === "codex") return (cfg.baseUrl || "https://chatgpt.com/backend-api/codex").replace(/\/$/, "")
  if (provider === "grok") return (cfg.baseUrl || "https://api.x.ai/v1").replace(/\/$/, "")
  if (provider === "claude") return "https://api.anthropic.com"
  if (provider === "antigravity") return "https://cloudcode-pa.googleapis.com"
  return (cfg.baseUrl || "").replace(/\/$/, "")
}

function headersFor(provider, blob, cfg) {
  const h = {}
  if (provider === "codex" && blob.accountId) {
    h["chatgpt-account-id"] = blob.accountId
    h["ChatGPT-Account-ID"] = blob.accountId
    h["originator"] = cfg.originator || "codex_cli_rs"
  }
  if (provider === "grok" && String(cfg.baseUrl || "").includes("grok.com")) {
    h["X-XAI-Token-Auth"] = "xai-grok-cli"
    h["x-grok-client-identifier"] = "grok-shell"
    h["x-grok-client-version"] = cfg.clientVersion || "0.2.103"
  }
  if (provider === "antigravity" && blob.projectId) {
    h["x-goog-user-project"] = blob.projectId
  }
  return h
}

export function createSubscriptionsService(deps) {
  return {
    // The resolved config snapshot. Cached: identical between loader/volatile-update
    // events, which is the guarantee issue #367 calls for.
    live: () => deps.live(),
    async available(provider) {
      if (provider) {
        if (!isProvider(provider)) return false
        const accs = await deps.listAccounts(provider)
        return accs.some((a) => a.hasToken)
      }
      const providers = ["codex", "claude", "grok", "antigravity"]
      const out = []
      for (const p of providers) {
        const accs = await deps.listAccounts(p)
        if (accs.some((a) => a.hasToken)) out.push(p)
      }
      return out
    },
    async request({ provider, path, method = "GET", headers = {}, body, signal, timeoutMs, sessionId }) {
      if (!isProvider(provider)) {
        const err = new Error("unknown provider: " + provider)
        err.code = "PROVIDER"
        throw err
      }
      if (!isAllowed(provider, path)) {
        const err = new Error("path not allowed for " + provider + ": " + path)
        err.code = "FORBIDDEN"
        throw err
      }
      const rawPath = String(path || "")
      if (rawPath.startsWith("//")) {
        const err = new Error("protocol-relative URL rejected: " + rawPath)
        err.code = "FORBIDDEN"
        throw err
      }
      if (rawPath.startsWith("http://") || rawPath.startsWith("https://")) {
        const initialCfg = typeof deps.vendorConfig === "function" ? deps.vendorConfig(provider) : {}
        const initialBase = baseFor(provider, initialCfg || {})
        let targetOrigin, baseOrigin
        try { targetOrigin = new URL(rawPath).origin } catch (err) { ignoreError("subscriptions.js: ignore", err) }
        try { baseOrigin = new URL(initialBase).origin } catch (err) { ignoreError("subscriptions.js: ignore", err) }
        if (!targetOrigin || !baseOrigin || targetOrigin.toLowerCase() !== baseOrigin.toLowerCase()) {
          const err = new Error("external origin rejected for provider " + provider + ": " + rawPath)
          err.code = "FORBIDDEN"
          throw err
        }
      }
      const list = await deps.listAccounts(provider)
      const thr = typeof deps.switchAtRemaining === "function" ? deps.switchAtRemaining() : (deps.switchAtRemaining ?? 0)
      const cooldownMs = typeof deps.cooldownMs === "function" ? deps.cooldownMs() : (deps.cooldownMs ?? 30 * 60 * 1000)
      // copy pool for rotation
      const pool = list.map((a) => ({ ...a }))
      // #1039: service requests honour the same cross-process account lease.
      const leaseStore = leaseStoreFor(deps)
      const tried = new Set()
      const attempts = []
      let lastError = null
      const breakerState = providerBreaker.allow(provider, Date.now())
      if (!breakerState.allowed) {
        const err = new Error(`provider ${provider} is in a temporary outage window`)
        err.code = 'PROVIDER_OUTAGE'
        err.status = 503
        err.retryAfterMs = breakerState.retryAfterMs || 0
        err.resetAt = breakerState.until || null
        throw err
      }
      while (true) {
        const pickRes = pickAccountWithTrace(pool, Date.now(), {
          switchAtRemaining: thr,
          model: body && body.model,
          family: modelFamily(provider, body && body.model),
          drainBeforeReset: typeof deps.drainBeforeReset === 'function' ? deps.drainBeforeReset() : deps.drainBeforeReset,
          drainSafetyPercent: typeof deps.drainSafetyPercent === 'function' ? deps.drainSafetyPercent() : deps.drainSafetyPercent,
          sessionId: sessionId || undefined,
          promptCacheTtlMs: typeof deps.promptCacheTtlMs === 'function' ? deps.promptCacheTtlMs() : deps.promptCacheTtlMs,
        })
        const account = pickRes.account
        if (!account) {
          if (lastError) throw lastError
          const err = new Error("no usable subscription account for this provider")
          err.code = "AUTH"
          throw err
        }
        if (tried.has(account.ref)) {
          if (lastError) throw lastError
          const err = new Error("all subscription accounts failed")
          err.code = "RATE_LIMIT"
          throw err
        }
        tried.add(account.ref)
        const currentAttempt = {
          attempt: attempts.length + 1,
          ref: account.ref,
          decisionReason: pickRes.trace.decisionReason,
          tier: pickRes.trace.tier,
          selectionMetrics: pickRes.trace.selectionMetrics,
          evaluations: pickRes.trace.evaluations,
          status: 'pending',
        }
        attempts.push(currentAttempt)
        // #1039: claim the account before spending quota; another instance
        // holding it means we must move on to the next account.
        const lease = leaseStore
          ? leaseStore.acquire(String(provider) + '#' + (account.ref || ''))
          : null
        if (lease && !lease.ok) {
          currentAttempt.status = 'lease_held'
          currentAttempt.leaseHolder = lease.holder
            ? { host: lease.holder.host, pid: lease.holder.pid, expiresAt: lease.holder.expiresAt }
            : null
          lastError = lastError || Object.assign(new Error('account leased by another instance'), { code: 'LEASE_HELD' })
          continue
        }
        try {
          const blob = await deps.ensureFresh(provider, await deps.loadBlob(account.ref), account.ref)
          const cfg = deps.vendorConfig(provider)
          const base = baseFor(provider, cfg)

          // normalize path and resolve target URL (#487)
          let targetUrl
          let baseOrigin = ""
          let basePath = ""
          try {
            const bUrl = new URL(base)
            baseOrigin = bUrl.origin
            basePath = bUrl.pathname.replace(/\/$/, "")
          } catch (err) { ignoreError("subscriptions.js: ignore", err) }

          const isAbsolute = rawPath.startsWith("http://") || rawPath.startsWith("https://")
          try {
            if (isAbsolute) {
              targetUrl = new URL(rawPath)
            } else {
              const cleanRel = rawPath.startsWith("/") ? rawPath : "/" + rawPath
              if (basePath && (cleanRel === basePath || cleanRel.startsWith(basePath + "/"))) {
                targetUrl = new URL(baseOrigin + cleanRel)
              } else {
                const cleanBase = base.replace(/\/$/, "")
                targetUrl = new URL(cleanBase + cleanRel)
              }
            }
          } catch {
            const err = new Error("invalid URL for " + provider + ": " + rawPath)
            err.code = "FORBIDDEN"
            throw err
          }

          if (!baseOrigin || targetUrl.origin.toLowerCase() !== baseOrigin.toLowerCase()) {
            const err = new Error("external origin rejected for provider " + provider + ": " + rawPath)
            err.code = "FORBIDDEN"
            throw err
          }

          if (!isAbsolute) {
            if (basePath && targetUrl.pathname !== basePath && !targetUrl.pathname.startsWith(basePath + "/")) {
              const err = new Error("path traversal rejected for provider " + provider + ": " + rawPath)
              err.code = "FORBIDDEN"
              throw err
            }
          }

          if (!isAllowed(provider, targetUrl.pathname)) {
            const err = new Error("path not allowed for " + provider + ": " + targetUrl.pathname)
            err.code = "FORBIDDEN"
            throw err
          }

          const url = targetUrl.toString()
          const extraHeaders = headersFor(provider, blob, cfg)
          const fetchImpl = pickFetch(deps, account.ref)
          const requestTimeoutMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : 30000
          const t0 = Date.now()
          const res = await fetchWithTimeout(fetchImpl, url, {
            method,
            headers: {
              Authorization: "Bearer " + blob.accessToken,
              Accept: "application/json",
              ...extraHeaders,
              ...headers,
              ...(body && typeof body === "object" && !(body instanceof Uint8Array) && !(typeof body === "string") ? { "Content-Type": "application/json" } : {}),
            },
            body: body && typeof body === "object" && !(body instanceof Uint8Array) && typeof body !== "string" ? JSON.stringify(body) : body,
            signal,
          }, { timeoutMs: requestTimeoutMs })
          // capture quota
          try {
            const snap = quotaSnapshot(provider, res.headers, null, Date.now())
            if (snap && typeof deps.rememberQuota === "function") deps.rememberQuota(account.ref, snap)
          } catch (err) { ignoreError("subscriptions.js: ignore subscriptions error", err) }
          if (!res.ok && res.clone) {
            try {
              const txt = await readTextLimited(res.clone(), 256 * 1024)
              let j = null
              try { j = JSON.parse(txt) } catch (err) { ignoreError("subscriptions.js: ignore subscriptions error", err) }
              if (j) {
                const snap2 = quotaSnapshot(provider, res.headers, j, Date.now())
                if (snap2 && typeof deps.rememberQuota === "function") deps.rememberQuota(account.ref, snap2)
              }
            } catch (err) { ignoreError("subscriptions.js: ignore subscriptions error", err) }
          }
          if (!res.ok) {
            const txt = await readErrorBody(res)
            const err = new Error("vendor http " + res.status + (txt ? ": " + txt.slice(0, 200) : ""))
            err.status = res.status
            if (res.status === 429) err.code = "RATE_LIMIT"
            else if (res.status === 402) err.code = "QUOTA"
            else err.code = "VENDOR"
            throw err
          }
          currentAttempt.status = 'success'
          providerBreaker.observe({ provider, ref: account.ref, outcome: 'success' })
          // #65: record in the request and cost history with decision trace (#517)
          if (typeof deps.recordHistory === "function") {
            try {
              deps.recordHistory({
                provider,
                ref: account.ref,
                sessionId: sessionId || undefined,
                model: (body && typeof body === "object" && body.model) || null,
                path,
                method,
                status: res.status || 200,
                ms: Date.now() - t0,
                kind: "request",
                decisionTrace: {
                  attempts,
                  finalOutcome: 'success',
                  chosenRef: account.ref,
                },
              })
            } catch (err) { ignoreError("subscriptions.js: ignore subscriptions error", err) }
          }
          if (lease && typeof lease.released === 'function') lease.released()
          return res
        } catch (err) {
          if (lease && typeof lease.released === 'function') lease.released()
          currentAttempt.status = 'failed'
          currentAttempt.switchError = err ? (err.code || err.status || err.message) : 'switchable'
          lastError = err
          providerBreaker.observe({
            provider,
            ref: account.ref,
            status: err && (err.status || err.statusCode),
            code: err && (err.code || err.name),
            outcome: 'error',
          })
          if (!isSwitchableError(err)) throw err
          const cooled = markCooldown(account, Date.now(), cooldownMs, modelFamily(provider, body && body.model), null, body && body.model)
          account.cooldownUntil = cooled.cooldownUntil
          if (cooled.cooldownModels) account.cooldownModels = cooled.cooldownModels
          if (typeof deps.rememberCooldown === "function") deps.rememberCooldown(account.ref, account.cooldownUntil, cooled.cooldownFamilies || null, cooled.cooldownModels || null)
          // try next account
        }
      }
    },
  }
}