# 📦 @goodandready/dsh-subscriptions

<div align="center">

<h3>Personal AI Subscription Bridge, Multi-Account Pool Rotation & Zero-Leak OAuth for DeepSeek Harness</h3>

<p align="center">
  <a href="https://www.npmjs.com/package/@goodandready/dsh-subscriptions"><img src="https://img.shields.io/npm/v/@goodandready/dsh-subscriptions.svg?style=for-the-badge&color=6366f1&labelColor=1e1b4b" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-10b981.svg?style=for-the-badge&color=10b981&labelColor=064e3b" alt="license"></a>
  <a href="https://github.com/topics/dsh-plugin"><img src="https://img.shields.io/badge/DSH-Plugin-8b5cf6.svg?style=for-the-badge&labelColor=2e1065" alt="DSH Plugin"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node-22%2B-f59e0b.svg?style=for-the-badge&labelColor=451a03" alt="Node version"></a>
</p>

<p align="center">
  <a href="https://goodandready.app/"><img src="https://img.shields.io/badge/All_Author_Projects-goodandready.app-ff4500.svg?style=for-the-badge&logo=rocket&logoColor=white&labelColor=1a1a2e" alt="All Author Projects"></a>
</p>

<p align="center">
  <a href="README.md"><b>🇬🇧 English</b></a> •
  <a href="README.ru.md"><b>🇷🇺 Русский</b></a> •
  <a href="README.zh.md"><b>🇨🇳 中文说明</b></a>
</p>

<table align="center">
  <tr>
    <td align="center">
      ⭐ <strong>If you like this plugin, please star it on GitHub</strong> — it shows me that the plugin is useful to you and motivates me to keep developing it.
      <br><br>
      🐛 <strong>If you find a bug or would like to request a feature</strong>, open a GitHub issue in any language — I will review your proposal and implement useful suggestions in a future plugin version.
    </td>
  </tr>
</table>

</div>

---

## ⚡ Overview

**`dsh-subscriptions`** bridges your paid personal AI subscriptions directly into **DeepSeek Harness** as first-class LLM providers.

Instead of burning expensive pay-as-you-go API credits for everyday agent tasks, `dsh-subscriptions` authenticates your existing web subscriptions through standard OAuth PKCE. It adds **multi-account rotation pools** that switch accounts when a rate limit or cooldown is reached, **preemptive quota switching** before a window runs dry, and an **in-process Cordis service (`ctx.subscriptions`)** that powers sibling plugins such as [`dsh-image-gen`](https://github.com/GooDAnDReaDY/dsh-image-gen) and [`dsh-grok-xsearch`](https://github.com/GooDAnDReaDY/dsh-grok-xsearch) with zero token leakage.

```mermaid
graph LR
    subgraph DSHCore [DeepSeek Harness Session]
        Agent[🤖 DSH Agent Execution] --> Router{Provider Router}
    end

    subgraph SubscriptionsCore [dsh-subscriptions Engine]
        Router --> Pool{Multi-Account Vendor Pool}
        Pool -->|Account #1| Acc1[👤 Primary Account: Active]
        Pool -->|Account #2| Acc2[👤 Secondary Account: Standby]
        Pool -->|Account #3| Acc3[👤 Fallback Account: Cooldown]
        Acc1 -->|HTTP 429 / Quota Limit| Rotate[Smart Quota & Cooldown Rotator]
        Rotate -->|Switches Traffic| Acc2
    end

    subgraph VendorBridges [Upstream Vendor Bridges]
        Acc1 --> B1[ChatGPT / Codex Backend]
        Acc1 --> B2[Claude Pro / Max Protocol]
        Acc1 --> B3[xAI / Grok Subscriptions]
        Acc1 --> B4[Google Cloud Code Assist / Antigravity]
    end

    subgraph EcosystemBridge [In-Process Cordis Service: ctx.subscriptions]
        Pool --> ImgGen[dsh-image-gen: Zero-Cost Image Drawing]
        Pool --> XSearch[dsh-grok-xsearch: Live Twitter Search]
    end

    style DSHCore fill:#1e1e2e,stroke:#89b4fa,stroke-width:2px,color:#cdd6f4
    style SubscriptionsCore fill:#181825,stroke:#cba6f7,stroke-width:2px,color:#cdd6f4
    style VendorBridges fill:#11111b,stroke:#a6e3a1,stroke-width:2px,color:#cdd6f4
    style EcosystemBridge fill:#181825,stroke:#f38ba8,stroke-width:2px,color:#cdd6f4
```

---

## ✨ Capabilities

### 🌐 Supported built-in subscription vendors

| Vendor Key | Subscription Tier | Protocol & Features |
|---|---|---|
| `codex` | ChatGPT Plus / Pro | Codex streaming responses, tool calling & image drawing (`/backend-api/codex/...`) |
| `claude` | Claude Pro / Max | Native Claude Messages protocol, usage tracking (`/v1/messages`, `/api/oauth/...`) |
| `grok` | xAI / X Premium | Real-time reasoning responses, billing checks & social search |
| `antigravity` | Google Cloud Code Assist | Antigravity engine (`/v1/loadCodeAssist`, `/v1/streamGenerateContent`) |
| `kimi` | Moonshot Kimi | OAuth Device Flow login, OpenAI-compatible chat |
| `glm` | Z.ai GLM Coding Plan | GLM coding endpoint, live quota monitor |
| `cursor` | Cursor | Cursor backend, billing-period usage dashboard parsing |
| `kiro` | AWS Kiro | Native AWS SSO OIDC / `kiro-cli` credentials, CodeWhisperer EventStream with reasoning, tools and images, live model catalog and credit usage |
| `copilot` | GitHub Copilot | GitHub Device Flow login, Copilot chat completions |
| `qwen` | Alibaba Qwen (DashScope) | OpenAI-compatible endpoint, API key auth |
| `ernie` | Baidu ERNIE (Qianfan) | OAuth2 token refresh via API Key + Secret Key, Wenxinworkshop chat |
| `spark` | iFlytek Spark | OpenAI-compatible Spark HTTP API |
| `jetbrains` | JetBrains AI Assistant | JetBrains AI relay |
| `perplexity` | Perplexity Pro | Sonar model catalog |
| `replit` | Replit Core | Replit AI API, connect-token auth |
| `cody` | Sourcegraph Cody Pro | Sourcegraph API, access-token auth |

**Adding a vendor is data, not code.** The OpenAI-compatible `/chat/completions` family — `replit`, `spark`, `cody`, `qwen` — is built from a profile by `createChatVendor()` (`lib/vendors/chat-vendor.js`). A new provider in that family needs a profile object, not a module:

```js
import { createChatVendor } from './chat-vendor.js'

const vendor = createChatVendor({
  id: 'my-provider',
  name: 'My Provider',
  apiBase: 'https://api.my-provider.example/v1',
  authorizeUrl: 'https://my-provider.example/keys',   // where a user gets a token
  models: [{ id: 'my-model', name: 'My Model', contextWindow: 128000, maxTokens: 8192 }],
  authFields: ['accessToken', 'apiKey'],   // blob fields to try, in order
  authStyle: 'bearer',                     // or 'token' when the vendor wants that
  missingAuth: 'My Provider requires an API key',
})
```

The same shape works from configuration: a `customVendors` entry with `protocol: chat` takes a `baseUrl` and a model list and skips the OAuth trio that the Responses-API profiles require:

```yaml
customVendors:
  - protocol: chat
    id: my-provider
    displayName: My Provider
    baseUrl: https://api.my-provider.example
    authStyle: bearer
    models:
      - id: my-model
        name: My Model
        contextWindow: 128000
        maxTokens: 8192
```

Providers whose protocol genuinely differs stay hand-written — `claude` (Anthropic messages), `codex` (Responses + device login), `antigravity` (Cloud Code Assist), `grok`, `copilot` (CLI and web modes), and `glm` / `kimi` / `kiro` / `cursor` / `perplexity` / `jetbrains`, which each have their own quota endpoints. A test (`test/declarative-vendors.test.mjs`) fails if one of those is folded into the chat factory, so the boundary is a decision rather than an accident.

#### Where a pack's quota comes from

A pack may also declare its quota endpoint, and then the pool rotates on it like any built-in vendor. This is the part that used to require code: every vendor with a quota implemented the same pipeline by hand, and a wrong assumption about someone's response shape shipped as a release instead of failing a test.

```yaml
providerPacks:
  - id: my-provider
    displayName: My Provider
    authUrl: https://auth.my-provider.example/authorize
    tokenUrl: https://auth.my-provider.example/token
    baseUrl: https://api.my-provider.example
    clientId: my-client-id
    quota:
      path: /usage            # relative to baseUrl; absolute URLs are rejected
      method: GET             # GET or POST
      extract: deepest        # deepest | billing | field
      field: quota.used_percent   # required only for extract: field
      credits: auto           # auto | none | bool — see below
      resetField: reset_at
      timeoutMs: 15000
```

`extract` names the shape of the response, not a regex over it:

* `deepest` — walk the body and take the highest used percentage. Handles both `used_percent`-style numbers and `remainingFraction` fractions.
* `billing` — a credits document (`monthlyLimit` + `used`) rather than windows.
* `field` — read one dotted path and nothing else, for vendors that report a single number.

`credits` decides whether a spent window is still usable, which is the difference between "this account is out of quota" and "this account is spending overage":

* `auto` — read the `credits` node (`has_credits && !overage_limit_reached && balance > 0`).
* `bool` — read the path named in `field` and treat it as the answer.
* `none` — this vendor has no credit concept; a closed window is closed.

Leaving `quota` out is fine: the pack then has no quota source, and the card reports usage as unknown rather than inventing one.

The declared shapes are covered by `test/fixtures/quota-shapes.json` and `test/pack-quota.test.mjs`. Those fixtures are recorded bodies, including the codex one that was misread in 0.9.3 — a pack whose declaration does not reproduce them is rejected by `POST /dsh-subscriptions/provider-packs/validate`.

---

### 🔄 Multi-account rotation, cooldowns and quota

* **Multi-account pooling** — attach several accounts per vendor (`CODEX_OAUTH_1`, `CODEX_OAUTH_2`, …) and keep them in one pool.
* **Per-account enable switch** — disable one account without deleting its credentials or settings. Disabled accounts are skipped for routing, background probes, usage refresh and model refresh, while the toggle stays part of the saved slot config.
* **Account-isolated routes (`accountRoutes: true`)** — the first enabled seat keeps `<vendor>`, additional seats become `<vendor>-account-<index>`, and each isolated request is pinned with `onlyRef`; the picker is filtered to that seat's last-known model catalog.
* **Evergreen families and seat limits** — dated snapshots collapse to the newest member of each model family in the picker, while old session ids still resolve; per-slot `enabledFamilies` narrows a seat, and `modelLimits` applies context/output overrides by exact model or family.
* **Automatic 429 failover** — when an account hits a rate limit (`429`, `RATE_LIMIT`, `QUOTA_EXCEEDED`), traffic fails over to the next healthy account immediately.
* **Preemptive quota switching (`switchAtRemaining`)** — rotate to the next account before the current one reaches zero, when its window reset is still far away.
* **Dynamic cooldown calculation** — upstream headers (`Retry-After`, `x-ratelimit-reset`, ISO dates, epoch timestamps) decide when an account comes back, so it is restored when the window resets instead of after a fixed guess.
* **Transport failures are not account faults** — a connection-level error (`connect-timeout`, `ECONNREFUSED`, `ENOTFOUND`, TLS, gateway `5xx`) says nothing about the account. It gets a short bounded retry and never spends the quota cooldown a real `429` earns. The stored cooldown also records *why* it exists, so the card and the diagnostics report can tell an unreachable upstream from an exhausted quota.
* **Family-scoped cooldowns** — a rate limit on a reasoning model cools down only that account's reasoning family; standard models on the same account keep working.
* **Bounded concurrency queue** — `enableQueue`, `accountMaxConcurrency`, `maxQueueSize` and `queueTimeoutMs` cap active streams per account, so a burst cannot turn into a wall of `429`s.
* **Cache-aware session pinning** — keeps session affinity for prompt-caching providers (Claude, Codex, Antigravity, Grok) to maximise cache reuse, and strictly releases the pin when an account enters cooldown, quarantine or exhaustion.
* **Per-account health and latency** — every slot records live upstream round-trip time (`latencyMs`) and a health score. An account that was never probed reads `unprobed`, not a perfect score nobody measured.
* **Live quota countdown** — account cards and the session pill show a second-by-second countdown to the next rolling-window reset (`five_hour`, `seven_day`, `primary_window`).
* **Cascading fallback across vendors** — configure provider fallback ordering with interactive reordering in the Web UI.
* **Safe reset credits** — the Codex card shows how many quota reset cards remain and when the earliest expires. Consuming one requires an explicit confirmation checkbox plus a five-second hold, and a host-side single-flight lock makes a double click unable to spend two cards. Verdicts are shown verbatim: `reset`, `nothing to reset`, `no usable credit`, `already redeemed`.

---

### 🛡️ Resilience and fallback

* **Seamless local fallback (`ollamaFallback`)** — when every account of a provider is exhausted or unreachable and nothing has streamed yet, the chat continues on a local model (`ollamaFallbackModel`, or the first model from `/api/tags`). The switch is logged and recorded in request history as `kind: fallback`.
* **Local Ollama gateway** — when Ollama answers at `ollamaBaseUrl` (default `http://127.0.0.1:11434`), it appears in the native model picker with the models discovered from `/api/tags`. No API key needed, and it works with no internet at all.
* **Stream resilience** — idle SSE timeout, empty-response detection and a transient retry with account rotation, so a stalled connection does not end the turn.
* **Provider incident radar** — when several accounts of the same provider hit upstream 5xx/overload errors in a short window, the provider is paused temporarily and the existing cascade/Ollama fallback runs. Single-account 401/402/429 failures keep the normal per-account cooldown.
* **Passive Quality Sentinel** — a rolling per-account window watches HTTP 200 replies for malformed tool calls, empty answers, truncated streams and a tokens/sec collapse against a 7-day baseline. A degraded account loses a bounded share of its rotation weight instead of being blocked, and returns to full weight after normal samples. Scores and reasons appear in `/status`, `/metrics` and the account card; `qualitySentinel.enabled: false` turns it off.
* **Fallback context compaction** — opt-in `fallbackCompaction` shrinks a copy of the history only when a cascade lands on a model with a smaller context window: old tool output and media are trimmed, middle turns dropped, and the system prompt, tool schemas, first user goal, recent turns and tool call/result pairs are preserved. A candidate that still cannot fit is skipped instead of receiving an oversized request.
* **Smart escalation** — opt-in `smartEscalation` pairs start on the economy model and move one step up to the flagship after a malformed, empty or truncated turn or a repeated identical tool call. The flagship is chosen before streaming, sticks for `stickTurns` requests and is refused when the budget or flagship availability blocks it.
* **Hedged requests** — opt-in `hedging` races one duplicate attempt on a second healthy account after `hedgeAfterMs`, returns the first meaningful chunk and aborts the loser with `hedge_lost` without touching its reliability or quarantine state. The gate skips small pools, large contexts, over-budget requests, background lanes and non-speed sessions.
* **Prefix-aware sticky routing** — opt-in `prefixAffinity` hashes only the immutable system prompt, tool schemas and first messages (16-hex SHA-256, never the raw text) and softly prefers a warm account for the vendor cache TTL. Queue-depth overflow, cooldown, quarantine and model rules fall back transparently and refresh the affinity entry.
* **Local response cache** — opt-in `responseCache` stores exact `temperature: 0` answers on disk with TTL, LRU limits, secret-scan skip and optional master-key encryption. With `encryptAtRest: true` (the default) a `masterKey` or `DSH_SUBSCRIPTIONS_MASTER_KEY` is required; without a key nothing is written in plaintext. Replays are local, skip the account lease and report cache-hit metrics; anything above `maxTemperature`, a bypass header or a failing disk path goes upstream.
* **Cache-aware sticky sessions** — a session stays on the same account and model for the configured prompt-cache TTL, then may move; a mid-stream failure releases the pin immediately. `/status`, `/metrics` and diagnostics expose active pins, cache hit rate and saved cache-read tokens.
* **Proactive token heartbeat** — background refresh runs *before* expiry, so the first query after a gap does not pay the refresh latency.
* **Guaranteed request timeouts** — vendor probes and quota calls carry explicit abort timers, so a hanging socket cannot wedge the pool during an outage.
* **Structured error handling** — no empty catch blocks; every ignored failure goes through a `bestEffort` helper into the diagnostics buffer instead of vanishing.
* **Canonical token accounting** — all streaming pipelines map vendor usage payloads into DSH's canonical `TokenUsage`, with counts guarded to non-negative integers. An unrecognised or partial payload yields zero, never `NaN`, and the adapter validates before a session is persisted.

---

### 🩺 Diagnostics, health and telemetry

* **Vendor Auth Doctor** — classifies provider authentication and connection errors (Cloudflare `403` / geoblock, expired tokens, revoked sessions, missing model scopes, exhausted quotas) and shows a verdict with an actionable recommendation in the account card.
* **Probing on demand** — a single `POST /dsh-subscriptions/probe?mode=check|ping|smoke` covers three questions: `check` refreshes the credential, reports quota and releases an automatic cooldown or quarantine; `ping` measures latency; `smoke` picks a connected account for you. A successful `check` does not disturb a manual park, because that is an operator decision.
* **Guided diagnostic wizard** — a step-by-step checklist verifying credentials, network and proxy reachability, token freshness and model-catalog reachability, without paid inference and with full secret redaction.
* **Rate-limit and quota alerts** — configurable thresholds (`alertThresholds`) fire in-app toasts and optional webhook events when an account enters quarantine, recovers, or crosses a quota threshold.
* **Live status bar** — host reachability with latency, connected-account count and pool size at the top of the settings card.
* **Session telemetry dashboard** — request counts, success rate, average latency and last activity, plus a curated model catalog preview with context windows and capability tags.
* **Recent-errors inspector** — an in-memory, sanitised ring buffer of the last failures, available in the Web UI and in the diagnostics report.
* **Flight Recorder** — an opt-in, RAM-only ring buffer of the last failed exchanges (HTTP ≥ 400, network errors, aborted SSE streams, invalid tool calls), with timings, message shape, whitelisted headers and a sanitized error body. The default `shape-only` mode never stores prompt text; `redacted-full` stores sanitized and truncated text. Browse, copy, export or clear it from the diagnostics panel or the `/dsh-subscriptions/flight-recorder` routes. The buffer disappears on restart and `diagnostics.flightRecorder.enabled: false` turns it off.
* **Decision tracing** — every account selection, rotation step, failure reason and cascade fallback is recorded as it happens, not reconstructed afterwards, and is exposed in telemetry and the diagnostics report.
* **Route simulator (`POST /dsh-subscriptions/routing/simulate`)** — dry-runs the real candidate filtering with `atTime` and what-if overrides (`429`, quarantine, budget, breaker, cooldown). It returns matched rules, every candidate with its exclusion reason, the selected account and the cascade fallback chain without touching leases, counters, history or provider state.
* **Priority lanes and quota reservations** — opt-in `quotaLanes` classifies requests as `interactive`, `subagent` or `background`/`cron`, keeps a reserved share of each account window for interactive work and downgrades, queues or rejects exhausted non-interactive lanes with `lane_quota_reserved`. The concurrency queue serves higher-priority waiters first and ages long waiters to avoid starvation; `/status` and analytics show per-lane request/token usage.
* **Peer state federation** — opt-in `federation` syncs compact HMAC-SHA256-authenticated lease, cooldown, quarantine and quota-delta events between trusted DSH nodes over HTTP push or a shared append-only file. Account ids are hashed, private/loopback peer URLs are rejected, replay nonces and timestamps are validated, and offline peers keep a bounded outbox without affecting local operation.
* **Geo-safe proxy failover** — `proxyGeoSafeFailover` supports `{ url, country, region }` entries in `proxyPool` and distinguishes Cloudflare/geo/auth proxy blocks from account failures. A blocked exit is quarantined per vendor and retried on another healthy proxy in the same country/region; `strictGeoMatch` never crosses countries, repeated 403s across the retry budget escalate to the account, and the API/UI expose per-vendor quarantine state.
* **Local OpenAI / Anthropic gateway** — opt-in `localGateway` exposes the subscription pool on a loopback listener (default `127.0.0.1:3091`) at `/v1/chat/completions`, `/v1/messages`, `/v1/messages/count_tokens`, `/v1/responses` and `/v1/models`, with SSE streaming, tool calls, client-disconnect cancellation and the normal rotation/cascade/budget-guard pipeline. Client tokens are stored as SHA-256 hashes, shown in clear once, can be paused or revoked immediately, and carry a preset, allowed models, daily USD spend cap and RPM/TPM limits; analytics attributes external usage by `clientId`. The settings card manages tokens, shows `OPENAI_BASE_URL` / `ANTHROPIC_BASE_URL` snippets and includes a live Gateway Activity Inspector with recent requests, masked accounts, usage, cost and pause/resume/revoke controls.
* **Observability export** — opt-in `observability.otlp` sends batched zero-dependency OTLP/HTTP JSON spans (`dsh.llm.request`, `dsh.route.select`, `dsh.upstream.attempt`) with sampling, bounded buffering, private-endpoint rejection and prompt/secret redaction. `/metrics` adds TTFT histograms, quota ratios, breaker state, background-loop failures and active leases; a Grafana dashboard and Alertmanager rules are in `docs/observability/`.
* **End-to-end smoke probe** — `POST /dsh-subscriptions/accounts/:id/smoke-probe` and `POST /dsh-subscriptions/proxies/:id/smoke-probe` run a five-step checklist (auth, assigned proxy, catalog, minimal streaming TTFT, optional tool call) with 15s step timeout, per-account cooldown, in-flight 409, masked credentials and persisted `lastProbe` results. The account card has a one-click probe checklist.
* **Subscription ROI & renewal advisor** — per-account billing metadata (price, currency, monthly/yearly cycle, renewal day/date, auto-renew, notes) is editable from the ROI card or `PUT /dsh-subscriptions/accounts/:id/billing-meta`. `GET /dsh-subscriptions/roi` shows paid vs API-equivalent value, ROI multiplier, idle days, verdicts and upcoming renewals; the weekly report includes the ROI table and one-shot reminders fire before renewal for idle or underutilized subscriptions.
* **Portable policy bundles & templates** — export the routing policy slices (`routingRules`, `taskRouting`, `scheduleRules`, `routingPresets`, `modelEquivalence`, `quotaPlan`, `experienceMode`) as a versioned JSON bundle with abstract roles instead of local account refs. Export refuses secrets and local paths; import previews role mapping, warnings and a diff before applying atomically with automatic backup and one-click rollback. Four built-in templates (`budget-saver`, `night-marathon`, `max-reliability`, `local-first`) are available from `/dsh-subscriptions/policy/*` and the settings card.
* **Anonymized diagnostics report** — one click produces a report (plugin and runtime versions, OS, per-vendor health counters, aggregate HTTP status counts, recent failures with their reasons and timings, non-secret settings) ready to paste into an issue. Tokens, emails, credential refs and proxy URLs are excluded, and tests enforce that.
* **Metrics endpoint** — a summary suitable for scraping, for operators who watch rather than click.
* **Non-blocking history store** — disk persistence is debounced asynchronously so a high-throughput stream does not block the event loop.

---

### 🔒 Credentials, privacy and proxies

* **Zero token leakage** — OAuth tokens are never returned over HTTP or rendered in the UI. The card receives masked labels, connection health and quota bars only.
* **Host-managed storage** — tokens live in the host credentials store (`$DSH_HOME/.credentials.yaml`). Whether the host provider encrypts that file is host-specific; set a plugin `masterKey` (or `DSH_SUBSCRIPTIONS_MASTER_KEY`) to seal saved credentials with the plugin's own AES-256-GCM layer. The accounts tab states the protection mode before the first save, and each saved account shows a lock badge only when the stored value is actually encrypted.
* **Privacy masking (`privacyMask`)** — one toggle masks personal data across the entire UI: emails render as `j***n@example.com` in account lists, status labels and check results. Masking happens server-side, so labels never leak through API responses either, and the stored data is never overwritten.
* **Per-account HTTP/SOCKS proxy (`proxyUrl`)** — every slot accepts its own `http://`, `https://` or `socks5://[user:pass@]host:port`. OAuth refresh, vendor checks and model requests for that account all go through it. Empty means direct.
* **One-click proxy check** — a real request to the vendor base URL through the configured proxy, reporting round-trip latency or the failure reason.
* **Request timings** — every recorded request carries its duration, so direct and proxied latency can be compared over time.
* **Vault export, import and sync** — encrypted backup through `/vault/export` and `/vault/import`, with optional WebDAV, Gist or S3 synchronisation and point-in-time snapshots that can be restored.
* **Redaction before storage** — the error buffer and every report strip bearer tokens, API keys, JWTs and `key=value` credentials before they are stored or returned.
* **Host trust rules** — custom vendor URLs and base-URL overrides are restricted to `https://`, with plain `http://` accepted only on loopback, so a bearer token cannot be redirected to an untrusted host.

---

### 🔐 Signing in without a browser

* **Automatic loopback callback (`autoLoopback`, on by default)** — for vendors whose redirect URI is a loopback address, the plugin starts a temporary local HTTP server and catches the callback itself. No URL pasting needed, and the paste fallback always stays available.
* **Device code login** — on a fully headless machine, request a short user code, open the verification page on any device, and the plugin completes the PKCE exchange. Supported for Codex and Grok (RFC 8628).
* **Headless paste fallback** — paste the redirected callback URL or the authorization code into the account card when neither loopback nor device flow is available.
* **Importing existing sessions** — discover credentials already on the machine (vendor CLI config files, GitHub CLI `hosts.yml`, Windows Credential Manager) instead of signing in again.
* **AWS Kiro SSO login** — sign in with the AWS SSO device flow (Builder ID or IAM Identity Center portal), or import the Kiro IDE token, split AWS SSO cache files and the `kiro-cli` SQLite store, including the client registration and profile ARN. Enterprise sessions refresh through AWS SSO OIDC. Device-login accounts do **not** read local CLI sessions by default: an expired session asks you to sign in again, and the per-account **Local session recovery** toggle opts in explicitly. When enabled, recovery only accepts a local Kiro session whose profile ARN or real email matches the account; a different profile is never switched silently. Browser OAuth is not used for Kiro. For an IAM Identity Center portal, set `kiroStartUrl` in `settings.yaml`; Builder ID uses the default `https://view.awsapps.com/start`.
* **Resilient refresh** — imported CLI sessions keep refreshing instead of dying after an hour, and a missing or invalid client credential is reported by name rather than as a generic upstream `400`.
* **Desktop app support** — non-HTTP app schemes (`dsh-app://`) get through the web-only host equality check while loopback socket verification and fail-closed cross-site protection stay in force.

---

### ⌨️ CLI and remote control

* **Status and usage from the shell** — `dsh-subscriptions status`, `usage --csv`, `config`, `sources`, `packs` and `doctor` read the running host without opening a browser.
* **Sign in from the shell** — `dsh-subscriptions login <provider> [--index N] [--device|--browser] [--no-wait] [--timeout sec]` starts browser or device-code sign-in, prints the URL or code, and waits until `/status` reports the account as configured. `--json` returns the start payload instead of waiting.
* **Weekly value report from the shell** — `dsh-subscriptions report [--json]` prints the same seven-day requests, tokens, API-equivalent value, ROI and fallback count as the Insights pane. Cost and ROI include configured accounts only, so an empty slot does not look like a paid subscription. `weeklyDigest` can also push it to the configured webhook once a week.
* **Provider catalog from the shell** — `dsh-subscriptions packs catalog [--json]` lists the starter templates used by the custom-provider wizard.
* **Writes from scripts** — `fast <session>`, `set <path> <value>`, `vault snapshot|restore` and `packs add` change state through the same trusted settings routes the UI uses.
* **Remote hosts** — point `DSH_SUBS_URL` at the host and pass `DSH_AUTH_TOKEN`; the helper sends it as a Bearer token. A valid token is accepted for writes without browser `Origin`/`Referer` headers, while explicit cross-site browser requests stay rejected.

---

### 🧠 Reasoning, effort and model catalog

* **Reasoning effort** — models advertise their supported levels from the live catalog; the chosen effort travels in each vendor's own protocol (Codex `/responses`, Claude adaptive thinking, Grok, Antigravity `thinkingConfig`).
* **Session-scoped control** — adjust effort (`low` / `medium` / `high` / `max`) or disable it per conversation through `GET`, `POST` and `DELETE /dsh-subscriptions/session-reasoning`.
* **Model-switch safety** — reasoning parameters are suppressed automatically when a session switches from a reasoning model to a standard one, avoiding upstream `400` parameter errors.
* **Claude adaptive thinking** — effort levels are gated per model; a model that does not support adaptive thinking rejects the parameter cleanly and the request proceeds unaugmented rather than failing with `400`.
* **Verbosity (`codexVerbosity`)** — `low` / `medium` / `high` is forwarded for Codex reasoning models; empty means protocol default.
* **Fast mode (`codexFastMode`)** — requests the priority service tier (faster, billed higher); the active-subscription chip shows a `⚡` prefix while enabled.
* **Dynamic model discovery** — a one-click sync queries live vendor `/v1/models` endpoints, so newly released and plan-specific models appear without waiting for a plugin update.
* **Catalog hygiene** — `hideDeprecatedModels` filters `test` / `preview` / `dev` / `alpha` / `beta` / `legacy` model ids out of the picker.
* **One context-window source** — model rules, plan upgrades and provider defaults resolve through a single module, so compaction budgets and picker badges cannot disagree.
* **Tiered thinking models** — Antigravity Flash exposes high, medium and low thinking levels with the matching upstream mapping, and reconstructed tool calls carry the signature Gemini expects, so multi-turn tool use survives validation.
* **Per-account plan badges** — plan and tier labels render beside the model, normalised per vendor.
* **Per-account billing attribution** — Claude billing state is kept per account rather than globally, so a multi-account pool does not mix attribution between accounts.

---

### 🎛️ Settings card, modes and widgets

* **Experience modes (`experienceMode`)** — one selector at the top of the routing settings decides how much of the policy surface the card presents. It is a **view**, not a second store: switching modes never writes, resets or hides a stored value, so leaving Power for Simple and coming back finds every number where you left it.
  * **Simple** — for one or two accounts. Rotation, cooldown, prompt-cache affinity and quota alerts only.
  * **Balanced** (default) — adds drain-before-reset, token refresh timing, daily warm-up, account lease and proxy pool. Proactive guard, schedules, routing presets and tool policies stay one disclosure away.
  * **Power** — every control, including the proactive quota guard, time-of-day rules, routing presets and tool policies.
  * A group the current mode does not present says how many settings it is holding back and points at Power, so nothing looks silently broken. An unrecognised value falls back to Balanced, never to Power.
* **Everything common is in the card** — account slots, `autoLoopback`, `privacyMask`, quota widgets, expiry notifications, fast mode, verbosity, Ollama fallback, the per-provider tool allowlist, transport timings and the cooldown and probe intervals. Only protocol identity (OAuth client ids, redirect URIs, base-URL overrides) and secrets stay in `settings.yaml`.
* **First-run path** — an empty card offers a three-step wizard (provider → browser, device code or local CLI import → verify) and shows the result of the connection check. Empty Overview, Dashboard and Accounts panes point at the same actions instead of rendering blank tables, and the Overview health strip can check one account in place with latency, remaining quota and released state. Settings search reports the match count, clears with one click and jumps to the first pane that has a hit.
* **Insights pane** — a dedicated tab combines the seven-day value report, an incident feed that explains *why* a request failed and offers the next action, a quota planner that projects a planned daily load against the reset window, deterministic subscription advice (idle plans, cooldowns, repeated rate limits) and a repair center for unhealthy accounts. Nothing changes configuration automatically.
* **Custom providers and catalog** — **Custom provider** in Accounts creates an OpenAI-compatible vendor (base URL, auth style, models) from a starter template; the same templates are available as `packs catalog`.
* **Capability-aware routing and budgets** — `taskRouting` keeps vision/tools/long-context requests on compatible accounts, `modelEquivalents` maps the fallback model per target provider, and `budgets` caps daily or session tokens/cost with a non-retryable `BUDGET_EXCEEDED` error.
* **Dismissible Star link** — the footer's `⭐ Star on GitHub` shortcut is a setting (`showStarLink`, on by default). Hiding it removes only the link; accounts, rotation, quotas and every other control keep working.
* **Composer quota indicator (`composerQuota`)** — renders beside the model switcher. Modes: `off`, `percent`, `bar` (a mini bar with green / amber / red thresholds) and `forecast` (a runway estimate from a recency-weighted burn rate; it says `calibrating…` until it has enough samples and `no usage` when nothing is consumed). It hides itself for local Ollama and when nothing is active.
* **SUBS session pill** — `SUBS (N)` in the session header with a pool-health LED (green below 50% max usage, amber 50–90%, red at or above 90%, grey when nothing is connected). Clicking it opens a console listing every account with its cooldown and quota.
* **Draggable HUD widget** — a floating bubble with a ring gauge of the active balance on `shell.overlay`, mounted through a portal. It drags anywhere, snaps to any screen edge within 24px, peeks when half-hidden and remembers its position.
* **Sidebar quota meter** — an optional always-available indicator in the sidebar footer.
* **Speed toggle** — an optional composer button for the Codex fast tier.
* **One-click updater** — the header shows the current version, an update badge when the registry has a newer release, and an Update button with a restart countdown. Update endpoints enforce loopback-only access, a dedicated header and same-origin checks.

---

### 🧩 In-process Cordis service (`ctx.subscriptions`)

Sibling plugins tap into subscription capabilities in memory, without an HTTP hop and without ever seeing a token:

```javascript
const res = await ctx.subscriptions.request('codex', '/backend-api/codex/images/generations', {
  method: 'POST',
  body: JSON.stringify({ prompt: 'Cyberpunk landscape', size: '1024x1024' }),
})
```

* **Zero overhead** — no intermediate HTTP loop; tokens stay in process memory.
* **Strict path allowlist** — calls are restricted to verified vendor endpoints, which prevents the service from becoming an SSRF primitive.
* **Image generation** — `ctx.subscriptionImages` exposes availability, sizes and generation for the providers that support drawing, routed through the same policy layer as the native tool.

---

### 🔌 Tools exposed to the agent

* **`image_generate`** — draw an image with an active subscription, optionally with up to five reference images for editing, honouring per-provider media policy and account rotation, and reporting a policy refusal as an error rather than an empty result.
* **Image-bearing tool results** — when a tool such as `read_image` returns a picture, Codex requests carry it as an `input_image` block instead of flattened file metadata, so the model can actually see the image; text-only results keep the plain string form.
* **Local tool calling** — the Copilot CLI driver translates CLI process output into streaming chunks and multi-turn tool-call deltas, so tool use works in CLI mode with no token emulation.

---

## 📦 Quick Installation

### Requirements

- Node.js 20+ and a DSH host in the supported range `>=0.2.1-rc.2 <0.4.0-0 || >=0.3.0-alpha.1 <0.5.0-0` that provides the credentials, settings and web-server services.
- Outbound HTTPS access to the selected vendor. Plain HTTP is accepted only for loopback targets such as local Ollama and explicitly allowed private sync destinations.
- No vendor API key is needed for browser, device-code or local-session import. Enterprise Kiro accounts import their AWS SSO registration and profile ARN automatically from the local Kiro installation.

```bash
dsh plugin --profile web add @goodandready/dsh-subscriptions
```

> [!IMPORTANT]
> Restart DSH Web UI after installation (`systemctl --user restart dsh-web`) and open **Settings → Plugins → Plugin Settings → Subscriptions** to link your accounts.

### First subscription in five minutes

1. Open **Settings → Plugins → Plugin Settings → Subscriptions**.
2. Press **Start setup** on the empty card and choose a provider.
3. Pick browser sign-in, device code for a headless host, or **Import local CLI session**.
4. Press **Verify connection**. The result shows latency and any released cooldown or quarantine; **Done** opens Accounts.

The wizard is offered only while no account is configured, and the empty Overview, Dashboard and Accounts panes point back to it. On a server without a browser the same flow works from the shell: `dsh-subscriptions login <provider> --device`.

---

## ⚙️ Configuration Reference (`settings.yaml`)

> [!TIP]
> **UI card vs YAML overrides.** Everything you are likely to change — account slots, `autoLoopback`, `privacyMask`, quota widgets, expiry notifications, fast mode, verbosity, Ollama fallback, the per-provider tool allowlist, transport timings and the cooldown and probe intervals — is editable in the card (**Settings → Plugins → Plugin Settings → Subscriptions**). Only protocol identity (OAuth client ids, redirect URIs, base-URL overrides) and secrets belong in `settings.yaml`.

```yaml
dsh-subscriptions:
  switchAtRemaining: 1
  cooldownMs: 60000
  autoLoopback: true        # catch loopback OAuth callbacks automatically
  privacyMask: false        # mask emails and account identifiers in the UI
  experienceMode: balanced  # simple | balanced | power — how much policy the card presents first
  ollamaBaseUrl: http://127.0.0.1:11434  # local Ollama gateway
  ollamaFallback: true      # seamless fallback when all accounts are exhausted
  ollamaFallbackModel: ''   # empty = first model from /api/tags
  hideDeprecatedModels: false # filter test/preview/beta/legacy model ids
  codexVerbosity: ''        # low | medium | high (text.verbosity)
  codexFastMode: false      # service_tier priority (1.5x speed tier)
  composerQuota: 'off'      # composer indicator: off | percent | bar | forecast
  sidebarQuotaDisplay: 'off' # sidebar meter: off | auto | always
  showSpeedToggle: false    # show the Codex Speed button in the composer
  showSubsPill: false       # show the SUBS indicator in the chat header
  showStarLink: true        # show the ⭐ Star on GitHub shortcut in the settings card footer
  enableToasts: true        # in-app toast alerts on quarantine and quota events
  enableQueue: true         # bounded concurrency queue to prevent bursts of 429 errors
  accountMaxConcurrency: 2  # max concurrent active streams per account
  maxQueueSize: 20          # max queue depth before load shedding
  queueTimeoutMs: 30000     # max queue wait before timeout
  connectAttemptTimeoutMs: 1500 # per-address connect floor for plugin network calls
  rateLimitMaxWaitMs: 0     # upper bound on waiting out a rate-limit window
  rateLimitWait: true       # false = fail fast instead of waiting for the window
  toolPolicies:             # per-provider tool allowlist
    codex: { web: true, image: true, video: false, search: true, tools: true }
  qualitySentinel:          # #1268: soft HTTP-200 degradation detector
    enabled: true
    windowSize: 30
    minSamples: 5
    degradedScoreThreshold: 0.7
    tpsDropFactor: 0.35     # below 35% of the model baseline = degradation
    penaltyWeight: 0.25     # max share of rotation weight a degraded account loses
  diagnostics:
    flightRecorder:         # #1267: RAM-only failure ring buffer
      enabled: true
      mode: shape-only      # shape-only (no prompt text) | redacted-full
      maxEntries: 50
      maxBodyBytes: 16384
  fallbackCompaction:       # #1266: shrink history only when cascade target is smaller
    enabled: false
    keepRecentTurns: 6
    maxToolResultChars: 1500
    dropOldMedia: true
    safetyMarginPct: 10
  smartEscalation:          # #1269: economy model first, flagship on a proven struggle
    enabled: false
    pairs: []
    escalateOnMalformedToolCall: true
    escalateOnToolLoopCount: 2
    stickTurns: 2
    maxEscalationsPerSession: 5
  hedging:                  # #1263: one speculative duplicate after hedgeAfterMs
    enabled: false
    onlyInSpeedMode: true
    hedgeAfterMs: 4000
    maxHedgesPerRequest: 1
    maxBudgetPctUsed: 80
    skipIfContextTokensOver: 32000
  prefixAffinity:           # #1259: soft warm-prefix affinity
    enabled: true
    minPrefixTokens: 1024
    maxEntries: 500
    ttlByVendorMs: { claude: 300000, codex: 300000, antigravity: 300000 }
    allowBreakOnQueueDepth: 3
  responseCache:            # #1265: exact temperature=0 responses only
    enabled: false
    maxTemperature: 0
    ttlMs: 3600000
    maxEntries: 500
    maxSizeMb: 50
    encryptAtRest: true
    allowStreamingReplay: true
  quotaLanes:               # #1260: reserve quota for interactive traffic
    enabled: false
    reserveForInteractivePct: 30
    agingMs: 30000
    queueTimeoutMs: 0
    lanes:
      interactive: { priority: 100, maxSharePct: 100, onExhausted: reject }
      subagent: { priority: 50, maxSharePct: 70, onExhausted: downgrade, downgradeTarget: "" }
      background: { priority: 10, maxSharePct: 40, onExhausted: downgrade, downgradeTarget: ollama }
  federation:               # #1261: HMAC peer state sync (secret stays in env)
    enabled: false
    transport: http
    sharedSecretEnv: DSH_SUBS_FEDERATION_SECRET
    peers: []
    syncIntervalMs: 10000
    leaseTtlMs: 60000
  proxyGeoSafeFailover:     # #1272: same-region proxy failover
    enabled: false
    strictGeoMatch: true
    proxyQuarantineMs: 1800000
    maxProxyRetriesPerRequest: 2
  observability:            # #1270: OTLP traces + Prometheus labels
    prometheus:
      includeAccountLabels: false
    otlp:
      enabled: false
      endpoint: "http://127.0.0.1:4318/v1/traces"
      serviceName: dsh-subscriptions
      sampleRate: 1.0
      batchSize: 50
      flushIntervalMs: 5000
      headersEnv: ""
  localGateway:             # #1258: loopback OpenAI/Anthropic gateway
    enabled: false
    host: "127.0.0.1"
    port: 3091
    requireAuth: true
    defaultPreset: balanced
    maxConcurrentRequests: 8
  roiAdvisor:               # #1264: ROI & renewal reminders
    enabled: true
    remindDaysBeforeRenewal: 3
    idleThresholdDays: 14
    lowRoiThreshold: 0.5
  # Per-slot fields: expiresAt (ms epoch), proxyUrl (http/https/socks5://)
  accounts:
    codex:
      - ref: CODEX_OAUTH_1
        label: "Work Pro Account"
      - ref: CODEX_OAUTH_2
        label: "Personal Plus Account"
    claude:
      - ref: CLAUDE_OAUTH_1
        label: "Claude Max"
    grok:
      - ref: GROK_OAUTH_1
        label: "X Premium"
```


### Use the subscription pool from external CLI and IDE tools

Enable `localGateway.enabled: true` (loopback only by default), create a token in the settings card or with `POST /dsh-subscriptions/gateway/tokens`, then configure local tools:

```bash
export OPENAI_BASE_URL="http://127.0.0.1:3091/v1"
export OPENAI_API_KEY="dshgw_..."
export ANTHROPIC_BASE_URL="http://127.0.0.1:3091"
export ANTHROPIC_API_KEY="dshgw_..."
```

OpenAI SDK, Aider and Continue use `/v1/chat/completions` and `/v1/models`; Claude Code uses `/v1/messages`. Requests still rotate through balances, quota windows, cascade fallback and `budget-guard`, and appear in analytics under the token's `clientId`. Revoking a token takes effect immediately; non-loopback binds require `allowNonLoopback: true` plus `requireAuth: true`.

### Custom providers and host trust

* `customVendors` entries require `https://` for `authUrl`, `tokenUrl` and `baseUrl`. Plain `http://` is accepted only for loopback hosts (`localhost`, `127.0.0.1`, `::1`).
* A `protocol: chat` entry needs `id`, `baseUrl` and `models`, plus optionally `authStyle` (`bearer` or `token`), `authFields`, `missingAuth`, `tools`, `generationParams` and `modelAliases`.
* Grok `baseUrl` overrides must point at `api.x.ai`, `grok.com` / `*.grok.com`, or a loopback host; anything else is rejected with `GROK_UNTRUSTED_HOST`, so bearer tokens never leave trusted xAI infrastructure.
* Antigravity CLI imports must configure `antigravityClientSecret`; the embedded default was removed, and a missing client id is reported explicitly instead of sending the browser to a failing consent page.
* `copilotCliPath` must point at a `copilot`, `github-copilot-cli` or `copilot-cli` binary; rename custom wrappers accordingly.
* Credential backup uses `/vault/export` and `/vault/import`; the legacy `/export`, `/import`, `/export-backup` and `/import-backup` routes were removed.

### Routing, model graph and budgets

```yaml
taskRouting: strict          # off | warn | strict
modelEquivalents:
  claude-opus-4:
    codex: gpt-5
    copilot: claude-sonnet-4
budgets:
  codex:
    dailyTokens: 2000000
    sessionTokens: 250000
    dailyCost: 12
```

`taskRouting: strict` drops accounts that cannot serve the request (vision, tools or the estimated context) and fails with `NO_COMPATIBLE_ACCOUNT` when none can. `warn` filters only when a compatible account exists. `modelEquivalents` is consulted before the built-in family heuristic; an unmapped model keeps the old behaviour. `budgets` are checked against request history before the upstream call; an exceeded limit returns `BUDGET_EXCEEDED` (HTTP 402) and is not retried as a rate limit, and `0` disables a particular limit. All three settings are validated when the config loads: an unknown `taskRouting` value, a malformed equivalence graph or a negative budget is rejected instead of being silently ignored.

---

## 🔌 HTTP API

The complete, generated route catalog follows. The routes you are most likely to call by hand:

| Route | Method | Purpose |
|---|---|---|
| `/dsh-subscriptions/status` | GET / DELETE | Pool status; `DELETE` clears alerts |
| `/dsh-subscriptions/probe?mode=check\|ping\|smoke` | POST | Probe one account: `check` refreshes and releases state, `ping` measures latency, `smoke` picks a connected account |
| `/dsh-subscriptions/diagnostics` | GET | Anonymized diagnostics report |
| `/dsh-subscriptions/flight-recorder` | GET | Recent failed exchanges (sanitized, RAM only) |
| `/dsh-subscriptions/flight-recorder/:id` | GET | One failure record |
| `/dsh-subscriptions/flight-recorder/:id/export` | GET | Download a sanitized bug-report bundle |
| `/dsh-subscriptions/flight-recorder/clear` | POST | Clear the failure ring buffer |
| `/dsh-subscriptions/diagnostic-wizard` | POST | Run the guided diagnostic checklist |
| `/dsh-subscriptions/proxy-check` | POST | Latency check of a slot's proxy |
| `/dsh-subscriptions/quarantine/park` | POST | Park an account into quarantine |
| `/dsh-subscriptions/quarantine/probe` | POST | Live warmup probe or forced release |
| `/dsh-subscriptions/alerts` | GET | Recent in-app alerts |

<!-- routes:begin -->

The plugin registers 81 exact routes on the DSH web server. This table is generated from `lib/` by `scripts/route-doc.mjs`; do not edit it by hand. Unless noted, routes accept same-origin or loopback requests, and mutating requests must carry `Origin` or `Referer` matching the host (#782).

| Route | Methods | Group |
|---|---|---|
| `/dsh-subscriptions/accounts/` | POST | accounts |
| `/dsh-subscriptions/accounts/local-recovery` | POST | accounts |
| `/dsh-subscriptions/accounts/next-slot` | POST | accounts |
| `/dsh-subscriptions/accounts/switch-organization` | POST | accounts |
| `/dsh-subscriptions/accounts/sync-models` | POST | accounts |
| `/dsh-subscriptions/alerts` | GET | alerts |
| `/dsh-subscriptions/analytics` | GET | analytics |
| `/dsh-subscriptions/analytics/savings` | GET | analytics |
| `/dsh-subscriptions/analytics/weekly` | GET | analytics |
| `/dsh-subscriptions/analyze-session` | POST | analyze-session |
| `/dsh-subscriptions/cache/clear` | POST | cache |
| `/dsh-subscriptions/cache/stats` | GET | cache |
| `/dsh-subscriptions/client.css` | GET | client.css |
| `/dsh-subscriptions/config` | GET, PUT | config |
| `/dsh-subscriptions/diagnostic-wizard` | POST | diagnostic-wizard |
| `/dsh-subscriptions/diagnostics` | GET | diagnostics |
| `/dsh-subscriptions/diagnostics/errors/clear` | POST | diagnostics |
| `/dsh-subscriptions/discover-local` | GET | discover-local |
| `/dsh-subscriptions/federation/events` | POST | federation |
| `/dsh-subscriptions/federation/status` | GET | federation |
| `/dsh-subscriptions/flight-recorder` | GET, POST | flight-recorder |
| `/dsh-subscriptions/gateway/activity` | GET | gateway |
| `/dsh-subscriptions/gateway/status` | GET | gateway |
| `/dsh-subscriptions/gateway/tokens` | DELETE, GET, POST | gateway |
| `/dsh-subscriptions/gateway/tokens/` | GET | gateway |
| `/dsh-subscriptions/health` | GET | health |
| `/dsh-subscriptions/heartbeat/run` | POST | heartbeat |
| `/dsh-subscriptions/history` | GET | history |
| `/dsh-subscriptions/import-local` | POST | import-local |
| `/dsh-subscriptions/import-token` | POST | import-token |
| `/dsh-subscriptions/instructions` | GET | instructions |
| `/dsh-subscriptions/logout` | POST | logout |
| `/dsh-subscriptions/metrics` | GET | metrics |
| `/dsh-subscriptions/models` | GET | models |
| `/dsh-subscriptions/oauth/callback` | GET | oauth |
| `/dsh-subscriptions/oauth/complete` | POST | oauth |
| `/dsh-subscriptions/oauth/device/poll` | POST | oauth |
| `/dsh-subscriptions/oauth/device/start` | POST | oauth |
| `/dsh-subscriptions/oauth/headless-info` | GET | oauth |
| `/dsh-subscriptions/oauth/headless-redirect` | GET | oauth |
| `/dsh-subscriptions/oauth/start` | GET | oauth |
| `/dsh-subscriptions/passport` | GET | passport |
| `/dsh-subscriptions/policy/export` | POST | policy |
| `/dsh-subscriptions/policy/import/apply` | POST | policy |
| `/dsh-subscriptions/policy/import/preview` | POST | policy |
| `/dsh-subscriptions/policy/rollback` | POST | policy |
| `/dsh-subscriptions/policy/templates` | GET | policy |
| `/dsh-subscriptions/presets` | POST | presets |
| `/dsh-subscriptions/presets/apply` | POST | presets |
| `/dsh-subscriptions/probe` | GET | probe |
| `/dsh-subscriptions/provider-packs/catalog` | GET | provider-packs |
| `/dsh-subscriptions/provider-packs/validate` | POST | provider-packs |
| `/dsh-subscriptions/proxies/` | POST | proxies |
| `/dsh-subscriptions/proxy-check` | POST | proxy-check |
| `/dsh-subscriptions/proxy/` | GET, POST | proxy |
| `/dsh-subscriptions/quarantine/park` | POST | quarantine |
| `/dsh-subscriptions/quarantine/probe` | POST | quarantine |
| `/dsh-subscriptions/queue` | GET | queue |
| `/dsh-subscriptions/quota-forecast` | GET | quota-forecast |
| `/dsh-subscriptions/quota/plan` | GET | quota |
| `/dsh-subscriptions/reset-credits` | GET | reset-credits |
| `/dsh-subscriptions/reset-credits/consume` | POST | reset-credits |
| `/dsh-subscriptions/reset-credits/prepare` | POST | reset-credits |
| `/dsh-subscriptions/roi` | GET, PUT | roi |
| `/dsh-subscriptions/routing/simulate` | POST | routing |
| `/dsh-subscriptions/routing/trace` | GET | routing |
| `/dsh-subscriptions/session-reasoning` | DELETE, GET, POST | session-reasoning |
| `/dsh-subscriptions/sources` | GET | sources |
| `/dsh-subscriptions/speed` | GET, POST | speed |
| `/dsh-subscriptions/status` | DELETE, GET | status |
| `/dsh-subscriptions/subscriptions` | GET | subscriptions |
| `/dsh-subscriptions/telemetry` | GET | telemetry |
| `/dsh-subscriptions/usage` | GET | usage |
| `/dsh-subscriptions/vault/export` | POST | vault |
| `/dsh-subscriptions/vault/import` | GET | vault |
| `/dsh-subscriptions/vault/snapshots` | GET, POST | vault |
| `/dsh-subscriptions/vault/snapshots/restore` | POST | vault |
| `/dsh-subscriptions/vault/sync/pull` | POST | vault |
| `/dsh-subscriptions/vault/sync/push` | POST | vault |
| `/dsh-subscriptions/vault/sync/status` | GET | vault |
| `/dsh-subscriptions/webhook/test` | POST | webhook |

<!-- routes:end -->

---

## 🖼️ Visual verification

![The Subscriptions settings card at v0.9.20 in Dark: host status, connected accounts and the per-account Enabled switch in the advanced slot settings](media/visual-verification.png)

Screenshot of the real plugin page from the isolated test profile: DSH serves this
package as `v0.9.7`, the component reports `Running`, and its settings surface is
registered. The image contains no accounts, tokens or personal data.

---

## 🌐 Localization

The plugin source language is English only. Every user-facing string goes through the locale mechanism and ships with an English source and a Simplified Chinese translation. Russian and other languages are provided at runtime by separate language plugins (for example `dsh-russian-lang`), which translate the registered locale keys — the package itself bundles no Russian strings.

## 🪞 Mirror

The GitHub repository is a sanitized distribution mirror: it ships product files only, without tests, build sources or internal tooling. `npm test` therefore only runs in the canonical Gitea repository; use the published npm package or the Gitea tree for development.

---

## 📄 License

MIT © [GooDAnDReaDY](https://github.com/GooDAnDReaDY)
