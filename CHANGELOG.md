## [Unreleased]

## [0.9.34] - 2026-12-27

### Added

- DSH 0.4 runtime compatibility: `engines.dsh` and the DSH host peer ranges now include the 0.4 release line (`>=0.4.0-rc.1 <0.5.0-0`), and the full server/browser suite passes against the 0.4.0-rc.1 host packages as well as the existing 0.2/0.3 cohorts.
- Local gateway OpenAI Responses API and Anthropic token counting: `POST /v1/responses` (non-stream and SSE with message, reasoning and function-call items) and `POST /v1/messages/count_tokens` (deterministic local estimate over system/instructions, messages/input and tools) reuse the existing gateway auth, limits, routing and usage accounting.
- Gateway Activity Inspector: `GET /dsh-subscriptions/gateway/activity` returns a bounded recent-request ring with client, endpoint, provider/model, masked account, status, TTFT, tokens, cost and sanitized errors, plus per-token requests/usage/cost/RPM/TPM. Tokens can be paused/resumed through `POST /gateway/tokens/:id/pause|resume` (paused keys get `403 token_paused`), and the settings card shows the live activity panel with pause/resume/revoke controls.

## [0.9.33] - 2026-12-27

### Added

- Subscription ROI and renewal advisor (#1264): per-account billing metadata (`monthlyCostUsd`, currency, billing cycle, renewal day/date, autoRenew, notes) is editable through `PUT /dsh-subscriptions/accounts/:id/billing-meta` and the ROI card. `GET /dsh-subscriptions/roi` calculates API-equivalent value per billing period, ROI multiplier, days since last use, active days, renewal dates (with short-month clamping for day 31), verdicts (`high_value`, `pays_for_itself`, `underutilized`, `idle_cancel_candidate`, `free`/`unpriced`), aggregate savings and upcoming renewals. The weekly report includes the subscription ROI table and next-7-day renewals; a background loop emits one-shot renewal reminders (`roiAdvisor`) for idle/underutilized subscriptions before renewal.
- Portable policy bundles and template library (#1273): export and import routing policy slices (`routingRules`, `taskRouting`, `scheduleRules`, `routingPresets`, `modelEquivalence`, `quotaPlan`, `experienceMode`) as a versioned JSON bundle with abstract roles instead of local account refs, a strict whitelist, secret/local-path scan refusal, role mapping and diff preview before applying, atomic settings save with automatic backup and one-click rollback. Four built-in templates (`budget-saver`, `night-marathon`, `max-reliability`, `local-first`) are available via `/dsh-subscriptions/policy/*` and the settings card.

## [0.9.32] - 2026-12-27

### Added

- Local OpenAI/Anthropic-compatible gateway (#1258): opt-in `localGateway` starts a loopback HTTP listener (default `127.0.0.1:3091`) with `/v1/chat/completions`, `/v1/messages` and `/v1/models`, SSE streaming, tool calls, client-disconnect abort and the normal adapter rotation/cascade/budget-guard pipeline. Client tokens are stored as SHA-256 hashes, returned in clear only once, can be revoked instantly and carry an optional routing preset, allowedModels, maxDailyUsd, RPM/TPM limits; `/dsh-subscriptions/gateway/status` and `/gateway/tokens` manage them. External spend is attributed by `clientId` in history and analytics. Port conflicts degrade the gateway without crashing DSH, non-loopback binds require `allowNonLoopback` plus auth, and the settings card issues tokens with ready `OPENAI_BASE_URL`/`ANTHROPIC_BASE_URL` snippets.
- OpenTelemetry and extended Prometheus observability (#1270): `observability.otlp` adds a zero-dependency batched OTLP/HTTP JSON exporter (`dsh.llm.request`, `dsh.route.select`, `dsh.upstream.attempt`) with sampling, bounded 200-span buffer, private/loopback endpoint rejection, env header loading and prompt/secret redaction. `/metrics` adds `dsh_subs_ttft_seconds` histograms by vendor/model, quota remaining ratio, circuit-breaker state, loop consecutive failures and active leases while keeping legacy metrics; account labels remain opt-in and model labels are normalised. Ready Grafana dashboard and Alertmanager rules live in `docs/observability/`.
- Account and proxy end-to-end smoke probe (#1271): `POST /dsh-subscriptions/accounts/:id/smoke-probe` and `POST /dsh-subscriptions/proxies/:id/smoke-probe` run a five-step checklist (auth/refresh, assigned proxy, catalog/quota, one-token stream with TTFT, optional tool call) with 15s per-step timeout, 15s cooldown, in-flight 409, bounded `max_tokens`, masked credentials and persisted `lastProbe` metadata. The account card adds a probe button with a step checklist.

### Fixed

- Account credentials view exposes `lastProbe`; gateway and probe routes are registered and covered by route smoke tests and documentation.

## [0.9.31] - 2026-12-27

### Added

- Priority lanes and quota reservations (#1260): opt-in `quotaLanes` classifies requests as `interactive`, `subagent` or `background` (unknown callers stay interactive), reserves a share of the account window for interactive traffic and downgrades, queues or rejects exhausted non-interactive work with `lane_quota_reserved`. The concurrency queue now serves higher-priority waiters first and ages long waiters to avoid starvation; `/status` and analytics expose per-lane usage.
- Peer state federation (#1261): opt-in `federation` exchanges compact HMAC-SHA256-authenticated lease, cooldown, quarantine and quota-delta events between trusted DSH nodes over HTTP peer push or a shared append-only file. Account ids are hashed, peers are validated as public http(s) URLs, replay nonces and timestamps are checked, offline peers keep a bounded outbox, and remote leases participate in account selection without touching local-only state on failure.
- Geo-safe proxy failover (#1272): `proxyGeoSafeFailover` stores optional `country`/`region` metadata on fallback pool entries and detects Cloudflare challenges, geo blocks, proxy auth errors and unreachable proxies. A blocked exit is quarantined per vendor and retried on another healthy proxy in the same region (never another country with `strictGeoMatch`); repeated 403s across the retry budget escalate to a normal account error, while a missing same-region proxy returns a diagnostic `proxy_ip_blocked` error without cooling the account.

### Fixed

- Normal status rendering tolerates minimal history test doubles and documents the new lane/federation/proxy controls in the settings card.
- Post-merge audit: an unavailable lane downgrade target now falls back to a lane reject with `downgrade_target_unavailable`; local cooldown clears and successful requests publish `cooldown.clear`/`quarantine.clear` federation events (suppressed for remote-applied changes) so peer state does not stay stale.

## [0.9.30] - 2026-12-27

### Added

- Prefix-aware sticky routing (#1259): an opt-in bounded LRU hashes the
  immutable system prompt, tool schemas and first messages (16-hex SHA-256)
  and softly prefers a warm account for the vendor cache TTL. Queue overflow,
  cooldown, quarantine and model rules fall back and refresh the entry.
- Local deterministic response cache (#1265): opt-in disk cache for exact
  temperature-0 requests with TTL/LRU bounds, secret-scan skip, master-key
  encryption at rest (plaintext writes are refused when encryption is on and no
  key exists), adapter replay without an account lease, stats/clear routes and
  metrics. The key includes provider, system prompt, resolved reasoning/tier and
  all request-shaping options so a config change cannot replay a stale answer.
- Route simulator (#1262): read-only `POST /dsh-subscriptions/routing/simulate`
  with `atTime` and what-if overrides, candidate exclusion reasons, selected
  account and cascade fallback chain. The HTTP route, CLI `simulate` command,
  WebUI form and `subscriptions_explain_route` agent tool share one engine; the
  account snapshot skips vendor probes, blob writes, billing alerts and
  expired-quarantine cleanup, and evaluates the provider breaker from a
  read-only snapshot.

### Fixed

- Prefix affinity now receives live per-account queue depth from the
  concurrency queue during stream rotation, so `allowBreakOnQueueDepth` breaks
  away from a busy warm account instead of only working in direct unit calls.

## [0.9.29] - 2026-12-27

### Added

- Opt-in fallback context compaction: when a cascade fallback lands on a model
  with a smaller context window, old tool output and media are trimmed and
  middle turns dropped while the system prompt, tool schemas, first user goal
  and latest turns are preserved (#1266).
- Smart escalation (#1269): opt-in `smartEscalation` pairs start on the
  economy model and move one step up to the flagship after a malformed, empty
  or truncated turn, or a repeated identical tool call. The escalated model is
  chosen before the stream starts, sticks for `stickTurns` requests and is
  refused when `maxEscalationsPerSession`, the provider budget or flagship
  availability blocks it. `/status` and `/metrics` expose escalations and
  reasons.
- Hedged requests (#1263): opt-in `hedging` races one duplicate attempt on a
  second healthy account after `hedgeAfterMs`, returns the first meaningful
  chunk and aborts the loser with `hedge_lost` without touching its reliability
  or quarantine state. The gate skips hedging below two healthy accounts, over
  `skipIfContextTokensOver`/`maxBudgetPctUsed`, in the background lane and
  outside speed mode. `/status` and `/metrics` expose hedges, wins and saved
  TTFT.

## [0.9.28] - 2026-12-26

### Added

- Passive Quality Sentinel (#1268): a rolling per-account window detects
  malformed tool calls, empty responses, truncated streams and tokens/sec
  drops while the provider still answers HTTP 200. The score is a soft
  rotation multiplier, never a hard block; `/status`, `/metrics` and the
  account card expose the score, status and reason, and the account recovers
  automatically after healthy samples.
- Flight Recorder (#1267): an opt-in, RAM-only ring buffer of the last failed
  exchanges (HTTP errors, network failures, aborted streams, invalid tool
  calls). Error bodies, headers and endpoints are sanitized and truncated
  before storage; `shape-only` keeps prompt text out of memory entirely.
  New `/dsh-subscriptions/flight-recorder` list, detail, export and clear
  routes, plus a diagnostics panel with copy and sanitized JSON download.

### Fixed

- The updater resolves the CLI working directory from `DSH_HOME`, including
  named profiles, instead of falling back to `~/.dsh/profiles/web`. Explicit
  `DSH_PROFILE_DIR` stays authoritative, malformed profile names cannot
  traverse the filesystem and a profile path that is a file disables the
  automatic update (#1251).

## [0.9.27] - 2026-12-24

### Added
- Vendored internal dsh-plugin-kit 0.2.0 into lib/kit/ (no runtime package dependency).
- Standard files and scripts/dsh-plugin-check.mjs; npm run check:self.

### Fixed

- Kiro tool results now accept DSH's `role: "tool"` shape, keeping each
  `toolCallId`, its text output and the error flag on the following request
  (#47).
- Kiro user images accept the hydrated `{ type: 'image', source: { type:
  'base64', … } }` block and forward the original bytes (#48).
- `parseKiroUsage` reads `currentUsage`/`usageLimit` and precision variants per
  breakdown row without double counting (#49).

### Changed

- Kiro local-session recovery is opt-in per account. Device login starts with
  it off and asks for a fresh sign-in; imported local sessions opt in
  explicitly. Recovery only accepts a matching profile ARN or real email and
  never switches to another profile silently (#50).
- The accounts tab states whether new credentials will be encrypted at rest
  before the first connection, and the stored record keeps its existing lock
  badge (#50).

## [0.9.26] - 2026-12-23

Routing intelligence release: Kiro device login, provider incident breaker and
cache-aware sticky metrics.

### Added

- Kiro AWS SSO device login: register an OIDC client, enter the one-time code
  at the AWS portal, and persist `clientId`/`clientSecret`/`profileArn` for
  native refresh. `kiroSsoRegion` and `kiroStartUrl` cover Builder ID and IAM
  Identity Center portals.
- Provider incident radar: a provider-wide breaker opens only on upstream
  5xx/overload evidence from multiple accounts, then falls through to the
  existing cascade/Ollama fallback and half-opens after cooldown.
- Cache-aware sticky metrics: normalized per-attempt cache samples, model
  lineage reset, cache hit rate and saved tokens in `/status` and `/metrics`;
  `session_id`/`conversationId` now share the same pin, and a mid-stream error
  releases it.

### Fixed

- Kiro device login sends the fixed AWS OIDC issuer, recognizes the
  `SlowDownException` header and merges the re-login blob while clearing stale
  refresh/quarantine state.
- A pinned session respects VIP/tag policy and resets its cache lineage when
  `touchSessionPin` sees a model change.
- Non-stream proxy requests now use the same session pin and prompt-cache TTL.

## [0.9.25] - 2026-12-19

- DSH 0.3 Desktop (#1247): write routes accept loopback requests carrying the `dsh-desktop-session` cookie (host-verified cookie, same as legacy dsh-auth path).
- DSH 0.3 routes (#1248): metrics and client.css declare explicit `auth: anonymous` with their own loopback guards.
- Hygiene (#1249): replaced silent void-catch blocks with ignoreError logging.

## [0.9.24] - 2026-12-18

Kiro native hardening release: stream errors, account rotation, region safety
and SSO registration matching.

- Fix: the AWS EventStream `error` member (`:event-type: error`) raises a
  `KiroEventError` instead of being ignored and ending as a successful finish
  (#1240).
- Fix: throttling/quota/auth/server Kiro exceptions map to 429/402/401/500/502,
  so account rotation and cooldown use the correct class (#1241).
- Fix: SSO and service regions are validated before hostname construction; an
  injected `serviceRegion` cannot redirect a bearer token to another host
  (#1242).
- Fix: split AWS SSO cache registration is selected by `clientIdHash`/`clientId`;
  a multi-account cache no longer mixes in another account's client secret
  (#1243).
- Fix: Kiro browser OAuth is rejected with an actionable Import local session
  message instead of opening a dead page (#1244).

## [0.9.23] - 2026-12-18

Native Kiro release: AWS SSO OIDC, CodeWhisperer EventStream, kiro-cli import
and live catalog/usage.

- Add: native Kiro `GenerateAssistantResponse` transport over AWS EventStream,
  with reasoning/text/tool-call blocks, images, tool results, usage frames,
  `EMPTY_RESPONSE` for metadata-only completions and `INCOMPLETE` for truncated
  streams (#1221, GitHub #42).
- Add: Kiro credential discovery from the Kiro IDE token, split AWS SSO cache
  files and the `kiro-cli` SQLite database; SSO OIDC and social token refresh;
  `ListAvailableProfiles` ARN discovery and one local-credential reload after a
  re-login invalidates the refresh token (#1221, GitHub #42).
- Add: live Kiro model catalog and credit usage from the management APIs, with
  static and legacy fallbacks when the account is offline (#1221, GitHub #42).
- Fix: the plugin updater accepts only exact registry package specs and places
  option terminators before dynamic arguments; credential-looking UI labels are
  stored under neutral dictionary keys with runtime aliases (#1237).

## [0.9.22] - 2026-12-18

Catalog and seat-limit release: evergreen families, per-seat family filters and
context/output overrides.

- Add: evergreen model-family grouping in the picker: dated snapshots collapse
  to the newest member of each family, while `resolveModel` still searches the
  full catalog so old session ids resolve (#1224, GitHub #45).
- Add: per-account `enabledFamilies` restricts a seat's picker/routing to chosen
  families; `modelLimits` applies context/output overrides per exact model or
  family, and live `maxOutputTokens` is passed through `resolveModel` (#1224,
  GitHub #45).

## [0.9.21] - 2026-12-18

Routing release: optional account-isolated provider routes and explicit-target
selection semantics.

- Add: optional account-isolated provider routes (`accountRoutes: true`). The
  first enabled seat keeps `<vendor>`, additional seats use
  `<vendor>-account-<index>`, and every isolated request is pinned with
  `onlyRef`. Models are filtered to the seat's last-known catalog
  (#1224, GitHub #45).
- Fix: an explicit single-account route (`onlyRef`) is no longer blocked by
  `poolEnabled: false` or a `poolModels` allowlist; both remain in force for
  automatic pool selection (#1224, GitHub #45).

## [0.9.20] - 2026-12-18

Credential lifecycle and account-control release: Claude Keychain sync,
account enable switches, and normalized reasoning metadata.

- Fix: Claude macOS Keychain sync unwraps the nested `claudeAiOauth` wrapper,
  tries the OS username account first, and preserves sibling keys on write;
  pasted access-only/refresh-only Claude OAuth tokens no longer corrupt the
  refresh token; successful probes release automatic quarantines; legacy
  `SESSION_REVOKED` is recognized alongside `TOKEN_REVOKED` (#1222, GitHub #43).
- Add: per-account `enabled` toggle. Disabled accounts keep credentials and
  settings but are skipped for routing, probes, usage refresh and model refresh;
  adapter sync emits `llm/models-updated` so the picker refreshes immediately
  (#1223, GitHub #44).
- Fix: reasoning metadata is normalized in `resolveModel`; catalog lookup is
  case-insensitive, Claude version-first/dot ids resolve, and GPT-5.2+/GPT-6
  advertise `xhigh` (#1225, GitHub #46).

## [0.9.19] - 2026-12-18

Streaming correctness release: reasoning, visible text and tool calls no longer
share block indices, and CI no longer races on act's action checkout cache.

- Fix: OpenAI, Google and Anthropic streams now allocate disjoint block indices
  for reasoning, visible text and tool calls, so tool calls are not dropped and
  visible text is not merged into reasoning. Truncated single-block streams
  report `INCOMPLETE`, reasoning no longer triggers the soft-failure sentinel or
  replays as visible history, and a stream that started cannot be retried into
  the same block indices (#1220, GitHub #41).
- CI: dependent test jobs run sequentially (`quality → node22 → host-cohort →
  parallel`) so they cannot corrupt the shared act action cache (#1227).

## [0.9.18] - 2026-12-17

The audit-hardening release: corrected analytics and routing estimates,
validated advanced configuration at load, carried session identity through
fallbacks, and repaired the release gate itself.

- Fix: release-check and the release-note generators now share the bracketed
  CHANGELOG heading format; 0.9.15–0.9.17 headings were normalized (#1204).
- Fix: the weekly report prices only configured accounts, so unconfigured slots
  no longer inflate subscription cost or distort ROI (#1205).
- Fix: task routing estimates hydrated base64 images as images instead of text
  tokens, so vision requests no longer fail the context check (#1206).
- Fix: `taskRouting`, `modelEquivalents` and `budgets` are validated when the
  config loads or is saved; malformed values fail with a named field instead of
  at request time (#1207, #1214).
- Fix: cascade, Ollama and subscription history entries carry `sessionId`, so
  session budgets see fallback and proxied usage (#1208).
- Fix: task-shape detection runs only when `taskRouting` is `warn` or `strict`
  (#1209).
- Fix: semver is pinned to 7.8.6 to clear GHSA-rfgr-cjwv-66j6 in the dev tree
  (#1210).
- Fix: the settings card no longer stays on "Loading settings" with an advanced
  routing policy; the visual-verification screenshot was refreshed for 0.9.18
  (#1214).

## [0.9.17] - 2026-12-13

- Add: module size policy in `docs/design/DESIGN.md` and a mechanical guard `scripts/check-module-size.mjs` in `npm test` and CI ? 800-line default, explicit ceilings for `lib/client.js` (3000) and `lib/client.accounts.js` (1000) (#1202).
- Changed: `.ua/` analyzer cache is ignored explicitly, so it can never enter the product tree (#1201).
- Changed: duplicate PR #1200 and its equivalent `fix/e2` branch were closed and removed after proving the tree matches `main` (#1201).

## [0.9.16] - 2026-12-12

- Fix:  теперь покрывает предрелизы 0.3 явно (`>=0.2.1-rc.2 <0.4.0-0 || >=0.3.0-alpha.1 <0.4.0-0`). Прежний диапазон не включал `0.3.0-rc.1` по правилам semver для prerelease, из-за чего загрузчик dsh 0.3.0-rc.1 отсекал бандл.

## [0.9.15] - 2026-12-12

- Compat: диапазоны совместимости с ядром расширены до `>=0.2.1-rc.2 <0.4.0-0`, пиры `@deepseek-ai/dsh-*` — `>=0.3.0-alpha.1 <0.4.0-0`. Проверено установкой в чистый профиль dsh 0.3.0-alpha.1.

Work in progress for the next release. Entries move to a versioned section
when the release is cut; keep them grouped by effect, not by commit.

---

## [0.9.14] - 2026-12-11

The coverage and routing-intelligence batch: add an OpenAI-compatible provider
without code, keep capability-specific requests on accounts that can serve them,
map fallback models explicitly, and cap runaway token/cost spend.

### Added
- Custom provider wizard in Accounts for OpenAI-compatible endpoints, with a
  starter template catalog; `dsh-subscriptions packs catalog` exposes the same
  templates from the shell (#1189).
- `taskRouting` keeps requests with images, tools or a long context on accounts
  whose capability manifest can serve them; `strict` fails loudly when none can
  (#1191).
- `modelEquivalents` maps fallback models per target provider instead of relying
  only on the built-in family heuristic (#1192).
- `budgets` caps daily or session tokens/cost per provider and returns a
  non-retryable `BUDGET_EXCEEDED` before the upstream call (#1193).
- Research note for Windsurf/Codeium documents the private Connect-RPC protocol
  and the no-go decision for a built-in adapter (#1190).

---

## [0.9.13] - 2026-12-11

The second batch of the UX roadmap: a retention loop built from measured data.
The card now shows what the subscriptions delivered, explains failures, plans a
quota runway, recommends what to change and groups repair actions in one place.

### Added
- Insights tab with a seven-day value report: requests, tokens, API-equivalent
  value, ROI, fallbacks and a daily chart. Daily buckets persist for 35 days, so
  the report survives the 1 000-row request history cap (#1179).
- Failure explainer: history is classified into auth, quota, rate limit, proxy,
  network, config, client-version, vendor and fallback incidents, and the
  diagnostics report exposes the same feed (#1180).
- Quota planner: project requests/day and tokens/request onto the current quota
  window, with days to exhaustion, reset sufficiency and upcoming resets
  (#1181).
- Subscription advisor: deterministic recommendations for idle plans, cooling
  or exhausted accounts, repeated rate limits and high error rates (#1182).
- Repair center: grouped unhealthy accounts with test, re-authorization,
  diagnostics and "check all" actions (#1183).
- `weeklyDigest` opt-in webhook report, and `dsh-subscriptions report [--json]`
  for the same seven-day summary from the shell.

---

## [0.9.12] - 2026-12-11

The first batch of the UX roadmap. An empty settings card now leads to a
verified connection in five minutes, a failed check opens diagnostics in place,
settings search is visible on every pane, and the same sign-in is available
from the terminal.

### Added
- First-run onboarding wizard in the settings card: choose a provider, then
  browser sign-in, device code or a local CLI import, then verify the connection
  without leaving the modal (#1162).
- Actionable empty states for Overview, Dashboard, Accounts, Vault snapshots and
  Routing sources, with a smoke test, provider picker or snapshot action where a
  blank table used to be (#1163).
- Provider health strip on Overview: run the existing per-account check in
  place, show latency, remaining quota and any released cooldown or quarantine,
  and open the diagnostic wizard directly from a failed check (#1164).
- Settings search now reports the match count, clears with one click and jumps
  to the first pane that has a hit (#1165).
- `dsh-subscriptions login <provider>` starts browser or device-code sign-in
  from the terminal, prints the URL/code and waits for `/status` to report the
  account as configured; `--json` returns the start payload (#1166).

---

## [0.9.11] - 2026-12-09

An audit release. It bounds every remaining upstream body read, gives the 0.9.9
Star shortcut an off switch, restores the missing 0.9.8 release note and pins the
patched dev toolchain.

### Added
- The `⭐ Star on GitHub` shortcut in the settings card footer is now a setting
  (`showStarLink`, on by default) and can be hidden without affecting accounts,
  rotation, quotas or any other control (#1155).

### Security
- Remaining upstream bodies are bounded: the shared `wire.readJson` vendor path,
  proxy pass-through, Ollama and Antigravity payloads, vault-sync JSON/text,
  quota/error bodies and the alert redirect drain now go through the limited
  readers, closing the paths 0.9.8 left unguarded (#1156).

### Fixed
- `CHANGELOG.md` records the 0.9.8 security release that was published without a
  section, so the release history no longer skips a version (#1154).

### Changed
- Dev toolchain: `cross-spawn` and `minimatch` overrides pin the patched
  `7.1.2`/`11.0.12` releases, so `npm audit` (including dev) is clean again; the
  advisories came through eslint and never reached runtime dependencies (#1157).

---

## [0.9.10] - 2026-12-04

A hotfix for Codex tool results. Images returned by a tool arrived at the model
as plain text, so a `read_image` result was described as file metadata instead of
a picture. Reported upstream as GitHub #40; the Anthropic path had the same defect
fixed in 0.7.21.

### Fixed
- Codex Responses: a tool result that carries images is now sent as rich
  `function_call_output` content (`input_text` + `input_image`) instead of a
  flattened string, so the model can see the image. Text-only tool results keep
  the original string shape.
- The version guard no longer rejects valid patches ending in zero (`0.9.10`,
  `0.9.20`, `0.9.90`): those are plain semver and npm preserves them. The guard
  now flags the shape npm actually normalises — a leading zero in a component
  (`npm version 0.6.09` writes `0.6.9`), which is what the historical `0.6.90`
  note described (#1150).

---

## [0.9.9] - 2026-12-04

### Added
- Added GitHub Star + Issue CTA banner in `README.md`, `README.ru.md`, and `README.zh.md` (#1143).
- Added unobtrusive `⭐ Star on GitHub` (`starRepo`) footer CTA link in `SubsSection` settings card (#1145), synced `lib/client.en.js`, `lib/client.zh.js`, and `docs/design/DESIGN.md`.

## [0.9.8] - 2026-12-01

A security release: upstream JSON reads are bounded and one unescaped history
field is fixed.

### Security
- Upstream provider and metadata responses are now read through `readJsonLimited`
  with a 2 MiB cap (content-length and streaming), so a broken or hostile endpoint
  cannot stream an unbounded body into memory (#1125).
- The subscriptions history table escapes the request status before inserting it
  into the page, matching the neighbouring fields (#1126).

---

## [0.9.7] - 2026-11-29

A hotfix release from the 0.9.6 audit. It restores writes for the CLI and the
documented remote helper and removes the two dead surfaces the audit found. No
user-facing UI changed; the settings card and every widget are the same as in
0.9.6.

### Fixed
- CLI and the documented remote helper can write again: a valid
  `Authorization: Bearer $DSH_AUTH_TOKEN` is now accepted before the mutation
  origin gate, so `fast`, `set`, `vault snapshot|restore` and `packs add` no
  longer answer 403 when they send only the bearer token. Explicit cross-site
  requests are still rejected first; a wrong or absent token stays closed.
- Removed the `contextWindowFor` convenience export; production resolves
  windows through `resolveContextWindow().window`.

### Changed
- `lib/messages.js` split into a stable facade plus `messages-shared.js`,
  `messages-openai.js` and `messages-providers.js`; the import surface is
  unchanged.
- `lib/routes/status-extras.js` split: `/diagnostic-wizard`,
  `/session-reasoning` and `/probe` moved to `lib/routes/status-tools.js`.

---

## [0.9.6] - 2026-11-27

A release with no product changes: it ships the guard that makes the release
pipeline tell the truth about its own credential. The three releases before it
each looked like a publishing bug in the package, and were not.

### Fixed
- The release pipeline now reports which npm credential it holds, and refuses to
  continue when that credential is dead. Three releases in a row (0.9.3, 0.9.4,
  0.9.5) failed at the publish step with a bare `E404`, which the registry
  returns both for "no such package" and for "you may not write here" — so the
  log never named the problem. What it actually was: the `NPM_TOKEN` secret
  existed and was passed to the job, but the registry no longer accepted the
  value, and nothing said so. Verified by running the pipeline: the same script
  printed `authenticated as goodandready` with the host token and nothing at all
  with the secret.
- The check runs in a dry run too, where the publish step is skipped — that is
  the mode the release is verified in, so a dead token is now caught before the
  tag rather than after it.
- A wrong token fails with a sentence that names what to regenerate, instead of
  `E404`.

_No user-facing behaviour changed in this release._

---

## [0.9.5] - 2026-11-25

One feature and the two defects found while building it. The feature is the
foundation for the registry idea: until now the codebase had no way to say what a
provider's quota response means except a function nobody tested against a
recorded body — which is why the previous release was three quota bugs in a row.

### Added
- A `providerPacks` entry can now declare where its quota comes from, so a vendor
  with a quota no longer has to be hand-written to have one:

  ```yaml
  quota:
    path: /usage          # relative to the pack's baseUrl
    method: GET
    extract: deepest      # deepest | billing | field
    field: quota.used_percent   # only for extract: field
    credits: auto         # auto | none | bool
  ```

  `extract` names a response shape rather than matching a regex against one, and
  `credits` is kept separate from the percentage on purpose — that is exactly the
  distinction whose absence blocked funded accounts in #1122. A pack without
  `quota` still works and reports usage as unknown instead of inventing it.

  The declared shapes are pinned by `test/fixtures/quota-shapes.json`: recorded
  bodies, including the codex one that was misread in 0.9.3, with the expected
  outcome next to each. A declaration that does not reproduce them is rejected by
  `provider-packs/validate`.

### Fixed
- A declarative pack or `protocol: chat` vendor was called through `vendor.usage()`
  even though the factory gives it none. The resulting `TypeError` was swallowed
  by the refresh loop's catch and reported as "Network timeout fetching usage", so
  a provider that never had a quota source looked like an unreachable one. The
  call is guarded now, and the card reports usage as unknown.
- A pack could set `quota.path` to an absolute or protocol-relative URL and send
  the account's bearer token to another host. Only paths relative to the pack's
  own `baseUrl` are accepted.

---

## [0.9.4] - 2026-11-25

Three fixes from outside: two reports that arrived through the GitHub mirror and
one found by the audit that followed them. All three had been shipping.

### Fixed
- **#1122** An account with purchased credit is no longer treated as exhausted.
  Codex reports a closed plan window and a credit balance at the same time, and
  upstream keeps answering on the overage; only the window was read, so the pool
  refused to send. Availability now comes from a separate `creditsAvailable` flag
  rather than from the percentage, and `usedPercent` stays truthful — the card
  still says the window is spent, because it is.
  Two things made this worth a release of its own. The report named three gates;
  the one that actually dropped the account was a fourth, checked earlier, so
  fixing exactly what was reported would have left the bug in place. And the
  account row is assembled field by field, so the flag needed one more hop to
  reach the pool — without it the tests would have passed and production would
  have behaved exactly as before.
- **#1123** Tools now carry `strict` explicitly on the Responses path. Some
  endpoints read an omitted `strict` as strict mode, where every schema property
  becomes required, so a tool declaring an optional parameter could not express
  "leave it out" — `subagent` sent `""` for provider and model on every call.
  The flag is set on the Responses path only: Chat Completions shares the builder
  and its vendors include proxies never tested against the field.
- **#1126 (audit)** Upstream error text is redacted before it reaches a response.
  `sanitizeSecrets` already covered bearer tokens, `ya29.` Google tokens, JWTs and
  `api_key=` in URLs, but 27 route handlers copied `err.message` out verbatim —
  and a provider's error body is exactly where the failing request, with its
  Authorization header, tends to be echoed back. They all go through one
  `errorMessage()` helper now.
- **#1125 (audit)** Dropping an account now also drops its stored ping and dynamic
  model list. Both were read by the card, so a re-added slot could show the
  previous account's latency and models until the next probe.

---

## [0.9.3] - 2026-11-21

The surface batch: the card is split into chunks, its state is grouped by
concern, the settings that needed a `settings.yaml` edit get controls, and three
diagnostic routes become one probe. Minor-looking work, but three public routes
were removed — see Changed.

### Changed
- **#1094** Seven settings that required hand-editing `settings.yaml` now have
  controls in the card: `connectAttemptTimeoutMs`, `rateLimitMaxWaitMs`,
  `rateLimitWait`, `toolPolicies`, `modelContextWindows`,
  `modelReasoningDefaults` and `modelPlans`. The YAML-only exception list drops
  from 39 to 32, and the settings-coverage guard fails if one of them becomes
  stale — that is what caught the removal being incomplete.
  The remaining 32 are deliberate: 24 are per-vendor protocol identity (OAuth
  client ids, redirect URIs, prompt prefixes, static model fallbacks) that a user
  sets once per install, and 8 are secrets or storage paths (`masterKey`,
  `leaseDir`, `vaultDeviceId`, `vaultPerDeviceKeys`) that must not be editable
  from a browser tab.
- **#1094** The public route surface shrank from 61 to 59. `/check`, `/ping` and
  `/smoke` were the same probe with different decoration: each resolved an
  account ref, refreshed the blob, called the vendor's check, timed it and
  recorded the verdict. They are now one `POST /probe?mode=check|ping|smoke`, and
  283 lines of handler became 170.
  The differences were never deliberate, and one of them was a defect: `/check`
  released an automatic cooldown after a successful probe while `/ping` did not,
  so the same account could stay parked after the card said it was healthy. Mode
  `check` releases state; `ping` and `smoke` do not.
- **#1094** Adding an OpenAI-compatible vendor no longer needs code. A
  `customVendors` entry can now declare `protocol: chat`, which takes a `baseUrl`
  and a model list and skips the OAuth trio (`authUrl`, `tokenUrl`, `clientId`)
  that the Responses-API profiles require. It builds through the same
  `createChatVendor` the built-in declarative vendors use, so each protocol
  family has one implementation. Before this, the only way to add a static
  endpoint was to write a module — with or without a config, which is the
  opposite of what the criterion asked.
  The two factories were never duplicates: `vendor-factory.js` speaks the
  Responses API (`/responses`) and `chat-vendor.js` speaks `/chat/completions`.
  Merging them would have been wrong; the fix was to let the profile choose.
- **#1094** `lib/client.js` is now **144,352 B**, under the 150,000 B the epic
  sets as an acceptance criterion. The last part to leave was the diagnostic
  wizard and the vault backup panel — 168 lines of render code that now live in
  `lib/client.modals.js`. Neither owned a hook, so both moved unchanged and take
  their state through props.
  The browser gate measures 57.02 / 54.65 / 37.99 across the chunks, up from
  36.93 / 58.62 / 37.84 when `client.js` alone was measured.
- **#623** The accounts pane left `SubsSection`: the block that renders every
  provider's slot list was a single 740-line IIFE reading 44 names out of the
  enclosing component's closure, which is why it could not be rendered or tested
  on its own. It is now `lib/client.accounts.js`, built by
  `createAccountsPane(deps)` and handed its state in one `scope` object, so every
  dependency is a name you can see.
  It owned no hooks, so moving it changes no behaviour. `lib/client.js` went from
  233,632 B at the start of this work to 153,393 B against the Store's 262,144 B,
  and `SubsSection` itself dropped from 2723 to 1996 lines.
  The extraction also made a latent dependency explicit: `SidebarQuotaCard` read
  the translator from module scope instead of props (#1107), which worked only
  because it sat in the same closure.
- **#1107** The four session widgets — SUBS pill, composer quota indicator,
  draggable quota capsule, sidebar meter — now load from
  `lib/client.widgets.js` instead of shipping in the main bundle.
- **#629** The OpenAI-compatible `/chat/completions` family — `replit`, `spark`,
  `cody`, `qwen` — is now built from a profile by `createChatVendor()`
  (`lib/vendors/chat-vendor.js`) instead of four near-identical modules. The four
  files went from 302 lines of duplicated protocol code to 163 lines of data plus
  one shared template, so a protocol fix lands once. Behaviour is pinned per
  vendor by `test/declarative-vendors.test.mjs`, including each vendor's own
  credential field and header prefix. Providers with genuinely different
  protocols stay hand-written, and a test fails if one is folded in.

### Fixed
- **#1101** A comment in `lib/headless-auth.js` named one of our own machines,
  and that line shipped in the 0.9.0-0.9.2 packages and the public GitHub tree.
  Replaced with a neutral description. New `test/anonymity.test.mjs` scans every
  published file for our host names, LAN addresses, developer paths and ssh key
  names, and fails the build on a hit; it also asserts each rule fires on a
  sample, so the guard cannot pass by being empty.

---

## [0.9.0] - 2026-11-17

The audit batch: measure the browser half, bring the managed settings into the
card, and make the documentation a product of the code.

### Added
- Browser-half test harness on jsdom: the real `client.js` is imported through
  its loader contract and mounted, so hook-order and portal defects fail the
  suite instead of reaching users (#1086).
- `lib/client.policy.js`: 44 managed settings that previously required a
  `settings.yaml` edit now have controls in the plugin card (#1087).
- `scripts/route-doc.mjs`: the README route catalog is generated from the code
  and checked in CI, so documentation cannot drift again (#1089).
- `scripts/version-guard.mjs`: rejects a version the registry would normalise,
  the shape that turned `0.6.90` into an unusable `0.6.9` (#1091).

### Changed
- `npm test` now runs two coverage gates: the server half keeps its 85/80/75
  thresholds, and the browser half is measured separately at its own floor.
- `docs/design/DESIGN.md` states where each setting lives and points at the
  guard test that enforces the rule instead of pinning a version (#1088).

### Fixed
- `docs/plans/` is no longer referenced as a live path; the browser chunks and
  the 127-key schema are described as they are (#1088).
- README route tables listed 55 routes while the code registered 61, and ten
  routes were undocumented (#1089).

---
## [0.9.1] - 2026-11-17

A follow-up to 0.9.0 driven by an external bug report (GitHub #36). Every item
here was reproduced against the code before it was fixed.

### Fixed
- **#1096** A transport failure is no longer treated as an account fault. One
  `UND_ERR_CONNECT_TIMEOUT` behind a proxy used to park a healthy account for the
  full cooldown (30m) plus quarantine (60m) and answer `no usable subscription
  account`; the account was fine. Connection-level codes (`UND_ERR_*`, `ECONNREFUSED`,
  `ENOTFOUND`, TLS failures) and gateway statuses (`502`/`503`/`504`) now form their
  own class: a short bounded retry, then an error that names the network cause,
  with no cooldown and no quarantine. Explicit `429`/`401`/`402` verdicts are
  unchanged.
- **#1097** One context window per account. The same codex model reported 200 000
  in the model catalogue, 128 000 in `accounts[].capabilities`, and the vendor
  rejected above 150 000. `lib/context-window.js` is now the only source, with
  model rules, plan upgrades and provider defaults in one place, so compaction
  budgets and picker badges agree.
- **#1098** An account that was never probed no longer reads `100 / healthy`.
  `computeHealthScore()` returns `null` without observations and the badge says
  `unprobed`; the settings table shows "not probed" instead of a green score
  nobody measured.

### Added
- **#1099** A successful `POST /dsh-subscriptions/check` now clears an automatic
  cooldown and releases an automatic quarantine, and reports what it cleared in
  `cleared: []`. Before this, users waited out the window (or restarted DSH) after
  the network recovered. A manual park is preserved, because it is an operator
  decision rather than a failure state.

### Verification
- Full suite: 1510 tests, exit 0.
- Coverage: server 93.62 / 80.30 / 87.35; browser 37.31 / 48.95 / 37.02.
- Pack size: largest file `lib/client.js` 233150 B.

## [0.9.2] - 2026-11-17

### Added
- **#1103** Experience modes: `experienceMode` (`simple` / `balanced` / `power`)
  decides how much of the policy surface the settings card presents first, so
  someone with two accounts is not asked to configure an account lease. A mode is
  a view over the same settings, not a second store — switching never writes,
  resets or hides a stored value. An unrecognised value falls back to `balanced`,
  never to `power`, and a group the current mode holds back says how many settings
  it is hiding.

### Verification
- Full suite: 1527 tests, exit 0.
- Coverage: server 93.67 / 80.12 / 87.38; browser 37.37 / 48.96 / 37.02.
- CI: quality, parallel-tests, node22-tests, host-cohort — all green.

---

## [0.8.1] - 2026-11-14

### Fixed
- **#1078** Antigravity upstream sentinel: a "no longer supported" notice inside an HTTP 200 response (no `finishReason`) is now detected in both the streaming buffer and the end-of-stream flush and raised as `CLIENT_OUTDATED` with a short preview and an update hint. The router treats it as fatal instead of rotating through every account; ordinary streams are untouched.

### Changed
- **#1077** Module split without behaviour change: `lib/routes/accounts.js` 703 -> 555 (`routes/login.js` for the chained-login slot, `routes/presets.js` for preset CRUD/apply), `lib/index.js` 614 -> 588 (`fetch-for-ref.js` for the per-account fetch factory). Routes, methods and payloads are identical; the route smoke test now counts the moved handlers in their own files.

### Verification
- Full suite: 1433 tests, 100% pass, exit 0.
- Coverage: lines 93.60%, branches 80.17%, functions 87.40%; pack size 231 388 B, 164 files, no internal artefacts.
- Preflight: FAIL=0.

## [0.8.0] - 2026-11-14

First minor release on top of the 0.7 line. No breaking changes: the bump marks
the end of the audit cycle (#1039-#1059), the four upstream/regression fixes and
the new routing, quota, media and operations surfaces shipped since 0.7.80.

### Highlights since 0.7.84
- Cross-process account lease (#1039) - two DSH instances no longer burn the same quota window.
- Settings that work again: the #1043 hook-order regression is fixed (#34, patch by GoldCatCar).
- Vendor drift fixed: Claude OAuth on `platform.claude.com` (#33), Antigravity client UA 2.32.0 (#32).
- Window-aligned quota forecast (#1041), chained logins (#1040), routing presets (#1045), time-of-day account windows (#1046, now normalised from config - #1076).
- Shareable subscription passport (#1048) and a fallback proxy pool (#1050).
- Client bundle split: 251 364 B -> 231 388 B with a 240 000 B ceiling; module decomposition (#1059); DESIGN.md as a contract (#1054); READMEs without release chronology (#1055).

### Verification
- Full suite: 1429 tests, 100% pass, exit 0.
- Coverage: lines 93.5%, branches 80.3%, functions 87.4%; pack size 231 388 B.
- Isolated test server: exact .tgz installed, health reports 0.8.0.

## [0.7.89] - 2026-11-14

### Fixed (external reports)
- **#34** React #310 broke Settings -> Subscriptions in 0.7.87 and 0.7.88: the settings-search effect introduced in #1043 was declared after the `if (!draft) return` loading branch, so the hook count changed between the first and second render. The effect is hoisted above the early return and depends on `Boolean(draft)`; a regression test now forbids any hook after that return. Analysis and patch by **GoldCatCar** (GitHub PR #35).
- **#33** Claude re-authentication: Anthropic moved the Claude Code OAuth flow to `platform.claude.com`. The authorize URL and `redirect_uri` are updated (the old console callback now redirects) and the default `claudeCcVersion` is bumped to 2.1.325.
- **#32** Antigravity streams: Cloud Code rejects every 1.x client by answering HTTP 200 with a "no longer supported" notice and no `finishReason`, which DSH reported as INCOMPLETE. The client user-agent is bumped to `antigravity/2.32.0`, a version the same token accepts.

### Added
- **#1048** Subscription passport: `GET /dsh-subscriptions/passport?format=md|html` renders a token-free, shareable report (masked labels, totals, empty state) in Markdown or standalone HTML.
- **#1050** Fallback proxy pool: `proxyPool` / `proxyPoolCooldownMs`; when an account has no `proxyUrl`, the next healthy pool entry is used, failures get an increasing cooldown, and `/status` exposes the pool health.

### Verification
- Full suite: 1424 tests, 100% pass, exit 0; new tests cover the hook order, the Claude endpoints, the Antigravity UA, the passport renderer and the pool.
- Coverage: lines ~93.9%, branches ~80.4%, functions ~87.1%; pack size 231 388 B.

## [0.7.88] - 2026-11-14

### Added
- **#1045** Session routing presets:
  - `lib/routing-presets.js` normalises, upserts (dedup by id or name, cap 20) and removes a named preset that bundles a model, a reasoning effort, an account rule and a fallback chain;
  - `lib/preset-session.js` binds a preset to a session;
  - `POST /dsh-subscriptions/presets` stores presets through the settings API and `POST /dsh-subscriptions/presets/apply` binds one to a session, returning its effort/model (presets are readable from `GET /config`);
  - `streamWithRotation` merges the bound preset account rule into the picker rules, so applying a preset changes account selection immediately.
- **#1046** Time-of-day account windows:
  - `lib/schedule-rules.js` (`normalizeScheduleRule`, `isScheduleActive`, `filterBySchedule`) supports explicit `tzOffsetMinutes`, weekday scoping, overnight windows and provider- or account-scoped rules, and never returns an empty pool;
  - `streamWithRotation` filters the pool by `config.scheduleRules` before any other selection step.

### Configuration
- New keys: `routingPresets`, `scheduleRules` (both empty by default, so behaviour is unchanged until configured).

### Verification
- Full suite: 1407 tests, 100% pass, exit 0; 17 new tests including a stream integration.
- Coverage: lines 93.9%, branches 80.4%, functions 87.1%; pack size 231 371 B.

## [0.7.87] - 2026-11-14

### Added
- **#1043** Settings search and a working Dashboard tab:
  - the tab bar and the searchable provider picker were already present; the Dashboard tab had no CSS rule and therefore showed every group, and the long form had no search;
  - added `[data-tab=dashboard]` pane rules, a settings search input that filters visible groups by heading/body text (Escape clears), and the `.dsub-search` / `.dsub-hidden` styles.
- **#1044** First-run onboarding:
  - a three-step block appears only while no account is connected: choose a provider (existing picker), find credentials the CLIs already stored (existing `discover-local`, imported through `import-local`), verify the connection (existing smoke test);
  - English and Chinese labels for every new string.

### Verification
- Full suite: 1390 tests, 100% pass, exit 0.
- Coverage: lines 93.9%, branches 80.4%, functions 87.1%.
- ESLint clean, TypeScript check clean, pack size OK (largest file 231 371 B against the 240 000 B client-bundle ceiling).

## [0.7.86] - 2026-11-14

### Added
- **#1041** Window-aligned quota forecast:
  - New `lib/quota-windows.js` (`forecastWindow`, `forecastWindows`) reports, per quota window: remaining percent, burn rate per hour, ETA to the safety floor, hours to reset, predicted percent at reset, a survives-to-reset verdict, confidence and sample count.
  - Confidence stays `calibrating` until 30 minutes of observations exist; a window without samples reports zero burn instead of a guess.
  - `GET /dsh-subscriptions/quota-forecast?provider=&ref=&safetyFloor=` (same-origin) exposes the report per slot and synthesises a window when a vendor reports only a bare percentage.
- **#1040** Chained account logins:
  - New `lib/login-queue.js` (`planNextSlot`) picks the first free slot index for a provider, fills gaps, ignores other providers and reports exhaustion at the 99-slot cap.
  - `POST /dsh-subscriptions/accounts/next-slot` reserves that slot through the settings API (same revision-safe path as `import-local`).
  - The provider card gained a **Connect another** button that reserves the slot and immediately starts the existing OAuth flow for it (EN/ZH labels).

### Verification
- Full suite: 1384 tests, 100% pass, exit 0.
- Coverage: lines 93.9%, branches 80.4%, functions 87.1%.
- ESLint clean, TypeScript check clean, pack size OK (largest file 227 556 B).
- Host cohort 0.2.1-rc.5 verified locally: 1384/1384.

## [0.7.85] - 2026-11-14

### Added
- **#1039** Cross-process and cross-machine account lease:
  - New `lib/account-lease.js` writes one atomic lease file per `provider#ref` under `$DSH_HOME/subscriptions/leases` (holder pid/host, acquire/heartbeat/release/list, TTL takeover after a crash).
  - `streamWithRotation` skips an account leased by another instance, records `lease_held` in the decision trace, and falls back to the shared pool (`lease_all_held`) only when every account is taken.
  - In-process `ctx.subscriptions.request` honours the same lease.
  - Settings `leaseEnabled` (default true), `leaseTtlMs` (60 s) and `leaseDir`; active leases exposed by `GET /dsh-subscriptions/status`.
- **#1053** `lowest-latency` rotation strategy is now selectable in settings (it was implemented but unreachable), with English and Chinese labels and a test that cross-checks the select against `rotate.js`.

### Fixed
- **#1058** Codex web search no longer defaults to a hardcoded model id: the setting is empty by default and the request omits `model` so the upstream picks its own; the body builder is exported and unit-tested.

### Performance & Packaging
- **#1057** English locale dictionary (~480 keys) moved into the lazy chunk `lib/client.en.js`; `lib/client.js` shrank from 251 364 B to 226 677 B (−9.8%) against the 262 144 B Store limit. Added a dedicated 240 000 B client-bundle ceiling (`scripts/pack-limits.mjs`, enforced by `check-pack-size.mjs`) plus a test proving the guard trips on an artificial oversize.

### Documentation
- **#1054** `docs/design/DESIGN.md` rebuilt as a current contract (300 lines instead of 780 with 43 version-stamped sections): added Feature Surface Map, Route Policy and Publication Set; corrected the stale "no CLI / no tools" claims.
- **#1055** All three READMEs lost their release chronology (35 version tokens removed, capability list renumbered); the settings samples no longer carry version tags.
- **#1056** Repository hygiene: orphaned worktree directories removed (5), stale `.planning/` archived.

### Refactoring
- **#1059** Oversized modules split without behaviour changes: `vault-sync.js` 782 → 415 (`vault-sync/remote.js`), `index.js` 656 → 595 (`oauth-html.js`, `image-service.js`, `startPendingSweep`), `accounts.js` 639 → 595 (`account-clock.js`, `account-master-key.js`). `client.panels.js` stays single with a recorded design decision.

### Verification
- Full suite: 1367 tests, 100% pass, exit 0.
- Coverage: lines 93.93%, branches 80.43%, functions 87.12%.
- ESLint clean, TypeScript check clean, pack size OK (largest file 226 677 B).

## [0.7.84] - 2026-11-13

### Fixed & Hardening
- **#1035** Background loops error logging & health monitoring:
  - Implemented `lib/loop-health.js` with deduplicated `logger.warn` reporting (5-minute cooldown per operation), consecutive failure tracking, and secret masking in error messages.
  - Wrapped background tasks in `lib/background-loops.js` (`heartbeat`, `probe`, `ollamaSync`, `vaultSync`, `digest`) via `safeLoop(...)`.
  - Exposed `backgroundLoops` health status in `GET /dsh-subscriptions/status` and `GET /dsh-subscriptions/diagnostics`, flagging warnings when consecutive failures >= 3.
  - Eliminated 45+ silent `.catch(() => {})` sites across `lib/` (`index.js`, `accounts.js`, `routes/*.js`, `vault-sync.js`, `wire.js`, `sse.js`, `alerts.js`, `client.panels.js`, `client.js`), ensuring all swallowed errors are recorded in the diagnostics ring buffer via `ignoreErr(label)`.
  - Added test suite `test/loop-health.test.mjs` and enforced clean catch audit in `test/catch-audit.test.mjs`.

### Verification
- Full test suite passing (100% pass, 0 failures), ESLint clean, TypeScript check clean.
- Coverage: lines 93.92%, branches 80.28%, functions 87.05%.
- DSH Preflight: `FAIL=0, WARN=3`.
- Pack size check: largest file `lib/client.js` 251,203 bytes (under 262 KB limit).

## [0.7.83] - 2026-11-10

### Added & Features
- **#1028** Cache-affinity session routing: expanded prompt caching support to Gemini, Kimi, and Qwen; registered `/dsh-subscriptions/routing/trace` route with per-session cache hit telemetry and decision reason.
- **#1029** Economic ROI & token savings analytics: implemented `calculateSavingsReport` engine and `GET /dsh-subscriptions/analytics/savings` route to calculate delivered value, prompt caching savings, and subscription ROI multipliers.
- **#1030** Sidebar quota indicator: registered quota card in `sidebar.footer.action` (`dsh-subscriptions-quota`) positioned above Settings, matching sibling plugins (Clinebot, OpenCode, Ollama), clicking it opens Subscriptions Center.
- **#1031** Central Subscriptions Center: registered central dashboard panel `SubscriptionsPanel` (`main: subscriptions-panel`) with tabs: Accounts Matrix, Routing Trace, Savings & ROI, and Activity.
- **#1032** Settings account polish: added per-account savings & quota badges in Settings and `sidebarQuotaDisplay` dropdown selector (`off`, `auto`, `always`).

### Security & Hardening
- **#1019** OAuth lifecycle decoupled: modernized `lib/loopback.js` with async server replacement and port release, decoupling OAuth completion from HTTP listener lifecycle.
- **#1020** Toast notification control: exposed and enforced `enableToasts` configuration in `pollAlerts` to allow users to disable toast popups.
- **#1021** Responsive HTML subscriptions table: structured `/dsh-subscriptions/subscriptions` with an adaptive CSS-styled HTML table showing account quotas, resets, and status.
- **#1022** Vault snapshot restore test suite: created comprehensive test suite `test/routes-vault-snapshots.test.mjs` verifying snapshot restore, preflight read error, and fail-closed handling during key rollback.
- **#1023** SSRF protection: blocked IPv6 transitional address ranges 6to4 (`2002::/16`) and Teredo (`2001:0000::/32`) in `lib/webhook-url.js`.
- **#1024** Request source validation: removed test-only step 7 host validation bypass from `isTrustedSettingsRequest` in `lib/http.js`.
- **#1025** Code cleanup: removed redundant `lib/utils.js`, unified logging with `ignoreError` in `lib/index.js`.
- **#1026** Route documentation sync: synchronized catalog of all 55 HTTP routes and added full `settings.yaml` reference in `README.zh.md`, `README.ru.md`, and `README.md`.
- **#1027** DEV repository hygiene: fast-forwarded DEV working copy, cleaned old merged branches and worktrees.

### Verification
- Full test suite passing (1,341 unit tests, 100% pass), ESLint clean, TypeScript check clean.
- Coverage: lines 93.9%, branches 80.2%, functions 85.1%.
- DSH Preflight: `FAIL=0, WARN=3`.
- Pack size check: largest file `lib/client.js` 250,391 bytes (under 262 KB limit).

## [0.7.82] - 2026-11-09

### Security
- **#1010** Cross-site data disclosure guard: added strict `isTrustedSettingsRequest(req, ctx)` check to `/dsh-subscriptions/subscriptions` route, blocking cross-site and unauthorized fetches from accessing account emails, quotas, and history.
- **#1011** SSRF protection: blocked IPv4/IPv6 translation Well-Known Prefix `64:ff9b::/96` (RFC 6052), Local-Use prefix `64:ff9b:1::/48` (RFC 8215), documentation ranges RFC 5737 (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`), RFC 3849 (`2001:db8::/32`), and Discard-Only RFC 6666 (`100::/64`) in `lib/webhook-url.js`.

### Fixed & Polish
- **#1012** API error contract conformance: unified error formats across `/discover-local`, `/import-local`, `/ping`, and `/webhook/test` to strictly return standard `{ ok: false, error: { code, message } }`.
- **#1013** Preflight conformance: replaced empty catch in `lib/client.js` settings.section slot registration with tracked diagnostics logging via `debugIgnored`.
- **#1014** Public facade completeness: exported utility helpers `clearIgnoredErrors`, `resetClientVersionCache`, `referenceImageRequest`, `modelAllowlistMode`, `resetRoundRobinState`, `isSecretLike`, `resetAuthFailureStreaks`, `resolvePublicHostname` in `lib/index.js`.
- **#1015** Bundle size optimization: extracted `ResetCreditsPanel`, `SubsPill`, and `QuotaCapsule` into `lib/client.panels.js`, reducing `lib/client.js` from 241,779 bytes (92.2% of Store limit) to ~209,800 bytes (~80.0%), leaving >52 KB of safe headroom.
- **#1016** Architecture documentation: documented the full catalog of all 54 HTTP routes and adapter endpoints in `docs/design/DESIGN.md`.
- **#1017** Functional test coverage: added comprehensive route tests in `test/routes-functional.test.mjs`, raising `lib/routes.js` test line coverage to 100%.

### Verification
- Full test suite passing, coverage gates green, package pack size check green (largest file 209 KB vs 262 KB limit), DSH preflight `FAIL=0`.

## [0.7.81] - 2026-11-07

### Security
- **#1001** SSRF protection: strict port matching and IPv6 bracket handling in `envProxyForUrl`; documented proxy DNS trust model where public IP resolution fail-closed checks precede outbound routing.
- **#877** Secret scrubbing: scrub JSON fields `authorization`, `proxy_authorization`, `proxyAuthorization`, `auth_token`, and `authToken` in `sanitizeSecrets` and `isSecretLike`.

### Fixed
- **#1003** Vault import atomicity: fail-closed preflight snapshot in `handleVaultImport` and `/vault/snapshots/restore` (abort on storage read failure instead of assuming missing credentials), preventing unintended credential deletion during rollback. Tracked rollback errors.
- **#953** Vault pull race condition: preserved tombstones during concurrent Vault pull & logout in `mutateBlob` and `saveBlob` via `preserveTombstone` option, preventing backup resurrection.
- **#1008** Preflight conformance: replaced empty catch blocks with tracked error logging (`ignoreError`), achieving `FAIL=0` on standard DSH preflight.

### Verification
- Added test suite `test/issues-1001-1008-followup.test.mjs` verifying #1001, #877, #953, #1003, and #1008.
- Preflight: FAIL=0, all tests passing, coverage gates green.

## [0.7.80] - 2026-11-06

### Security
- **#1001** SSRF protection: account for `NO_PROXY` / `no_proxy` in `envProxyForUrl` to enforce pinned DNS dispatchers on direct connections, preventing DNS rebinding.
- **#1005** Proxy password masking: safely mask proxy passwords containing Unicode, spaces, and percent-encoding in `publicConfig` and restore in `restoreMaskedSecrets`.
- **#877** Secret scrubbing: expanded `sanitizeSecrets` and `isSecretLike` to scrub camelCase JSON credential fields (`accessToken`, `refreshToken`, `idToken`, `sessionKey`, `sessionToken`, `apiKey`, `apiToken`, `clientSecret`, `privateKey`, `secretKey`, `proxyPassword`, `masterKey`, `passphrase`, `cookie`).
- **#940** Sensitive headers: masked `Proxy-Authorization`, `Cookie`, and `Set-Cookie` in custom vendors and provider packs.
- **#1006** Vault KDF safety: `encryptWithPassphrase` rejects unknown algorithms with an explicit error instead of silently falling back to legacy KDF.

### Fixed
- **#1002** Webhook delivery: follow same-origin redirects regardless of `Content-Length` header presence.
- **#1003** Vault import atomicity: transactional rollback of stored credential blobs if settings replacement fails during import or snapshot restore.
- **#953** Vault pull freshness: preserve newer local tokens in `mutateBlob` and strictly enforce cleared account tombstones.
- **#1004** Image reference builder: consolidated `referenceImageRequest` to delegate to production `codexBody` and `grokBody` from `lib/images.js`.

### Verification
- Dedicated test suite `test/issues-1001-1006.test.mjs` verifying all 9 issues.
- Preflight: FAIL=0, all tests pass, coverage gates green.

## [0.7.79] - 2026-11-06

### Fixed
- **#993** Re-exported media policy helpers (classifyMediaFailure, shouldRetryMedia, selectMediaAccount, resolveToolPolicy, toolAllowed) in index.js.
- **#994** Connected safeProviderIconUrl into accounts-describe.js for avatar URL validation and re-exported provider icon helpers in index.js.
- **#995** Removed stray validateReasoningEffort function reference from /dsh-subscriptions/session-reasoning response object in routes/status-extras.js.
- **#996** Re-exported refreshIsCurrent from account-reliability.js in index.js.
- **#997** Connected parseNpmVersion into client-version-service.js and re-exported client version helpers in index.js.
- **#998** Corrected example config defaults in README.md (showSpeedToggle: false, showSubsPill: false).
- **#999** Added functional test suite for POST /dsh-subscriptions/webhook/test covering method guards, same-origin validation, and delivery responses.

### Verification
- npm test: all tests passing, coverage and pack-size gates green.
- Preflight: FAIL=0, dead exports resolved.

## [0.7.78] - 2026-11-06

### Added
- **#991** All on-screen badges, pills, and widgets default to disabled:
  - Header SUBS pill (`showSubsPill`) defaults to `false`.
  - Composer Speed button (`showSpeedToggle`) defaults to `false`.
  - Quota widget placement (`quotaWidget`) defaults to `off`.
  - Status-bar quota scope (`composerQuotaDisplay`) defaults to `hidden`.
  - Composer quota indicator (`composerQuota`) defaults to `off`.
  All indicators are cleanly enabled by the user in Settings > Display.

### Fixed
- **#986** Added explicit HTTP method guard to `/dsh-subscriptions/oauth/headless-redirect`; non-GET methods now return `405 Method Not Allowed`.
- **#987** Connected `proxyPrecedence` from `account-reliability.js` into `proxy.js` and `index.js` for deterministic host vs plugin proxy resolution.
- **#988** Connected `mergeClaudeCredentials` into `import-auth.js` to merge credentials by token freshness (`expiresAt`) between file and keychain.
- **#989** Replaced server-side raw `console.log` with canonical `ctx.logger.info` in OAuth device flow (`routes/oauth.js`).
- **#990** Resolved documentation drift in `docs/design/DESIGN.md`.

### Verification
- `npm test`: 881 tests passing, coverage and pack-size gates green.
- Preflight: FAIL=0, 0 console.* outside client.

## [0.7.77] - 2026-11-05

### Fixed
- **#965** vault imports that use the legacy weak KDFs (DSHE1 scrypt, or DSHE2's 100k PBKDF2 fallback) now return `weakKdf: true`, the detected `kdf` and a re-export warning. Fresh DSHE2-600k/DSHE3 exports are unaffected.

### Verification
- `npm test`: 1301 tests, coverage (branch 80.6%) and pack-size gates green.

## [0.7.76] - 2026-11-05

### Fixed
- **#965** Claude keychain writes now feed the whole `security -i` command through stdin; the access/refresh token blob never appears on an argv. Tests cover the stdin runner and assert the secret is absent from the command line.
- **#966** remaining rotation hardening: one bare 401 no longer parks an account for 24 h (evidence such as `invalid_grant`/`revoked`, or two consecutive 401s within five minutes, is required); the rotation comparator is a strict deterministic weak ordering; cascade fallback maps known cross-vendor model families instead of sending the source id; `pickAccountWithTrace` no longer mutates caller pacing fields; the queue is created per plugin instance and shared by the adapter, status routes, diagnostics and accounts view.
- **#969** CI now has a `host-cohort` job that installs the production `0.2.1-rc.5` host packages and runs the full suite against them.
- **#970** release-chain controls are documented in `docs/RELEASE-SECURITY.md`; deploy supports a pinned `DEPLOY_KNOWN_HOSTS` secret (StrictHostKeyChecking=yes when present). Signed tags, npm provenance and Sigstore/SBOM attestations are explicitly documented as unsupported on this runner instead of being implied.

### Verification
- `npm test`: 1300 tests green locally and against the 0.2.1 host cohort; coverage (branch 80.5%) and pack-size gates pass.

## [0.7.75] - 2026-11-05

### Fixed
- **#981** deploy hardening: both Release and manual Deploy workflows now run the same `scripts/deploy-remote.sh`. Before installing, it scans the WEB profile for `file:/tmp/*.tgz` dependencies whose tarball disappeared and regenerates them from the published npm package, then installs, restarts, and verifies the health version. This prevents the stale-tarball deploy failures seen with `dsh-vision-bridge@0.6.23`.

### Verification
- `npm test`: 1291 tests, coverage and pack-size gates green (plus `bash -n` for the deploy script on Linux CI).

## [0.7.74] - 2026-11-05

### Fixed
- **#979** new independent `showSubsPill` setting controls the SUBS indicator in the chat header (default visible). It is discoverable next to the Codex Speed toggle, applies immediately without a reload, survives restarts, and only hides the pill: account tracking, rotation, quotas, toasts and the Speed setting stay active. `GET /status` reports the visibility so a reload restores the same state.
- **#974/#979** documented both visibility settings in the configuration reference.

### Verification
- `npm test`: 1289 tests, coverage and pack-size gates green. Tested against the released Web build; no Desktop-only code paths are involved.

## [0.7.73] - 2026-11-05

### Fixed
- **#967** quarantine persistence no longer writes synchronously on every success/cooldown transition: the in-memory pruning stays immediate, the disk write is debounced by one second, and pending data is flushed on plugin dispose and process exit. The `warmupAt` description now states local wall-clock/DST semantics.
- **#969** peer ranges collapse to the two tested cohorts (`^0.1.7-rc.2 || ^0.2.0-rc.1`), the cordis peer gets an explicit bounds test, the mirror no longer publishes `.gitignore`, and the README documents why the sanitized mirror is not a runnable test tree.

### Still open
- **#969** CI leg against the 0.2.1 host cohort.
- **#965**, **#966**, **#970**.

### Verification
- `npm test`: 1288 tests, coverage (branch 80.4%) and pack-size gates green.

## [0.7.72] - 2026-11-05

### Fixed
- **#960** settings panes now mount on first visit instead of all at once: Sources, Dashboard, Provider packs, Vault and Accounts render lazily and keep their state afterwards.
- Sources polling stops while the Routing tab is inactive and while the document is hidden; the reset-credit countdown moved into a `ResetCreditsPanel` leaf so its 1 s tick no longer re-renders the whole settings section.
- Model catalog filtering/sorting/slicing and the dirty-form comparison are memoized, removing repeated work on every render.

### Verification
- `npm test`: 1285 tests, coverage and pack-size gates green.

## [0.7.71] - 2026-11-05

### Fixed
- **#974** new `showSpeedToggle` setting controls the Codex Speed button in the composer toolbar. It defaults to visible, is saved with the plugin config (Web and Desktop), applies immediately after saving, and only hides the button — the selected speed mode, `/fast` command, subscriptions, quotas and other indicators are untouched. `GET /speed` now reports the current visibility so the button survives reloads.

### Verification
- `npm test`: 1284 tests, coverage and pack-size gates green (client 243564 B).

## [0.7.70] - 2026-11-05

Follow-up to the audit batch (remaining sub-items).

### Fixed
- **#958** the remaining user-visible literals are localized in both dictionaries: ErrorBoundary (title/unknown/retry), wizard counters, panel units (`snapshots/bytes/slots/models/healthy keys`), quota aria labels, active/fast badges, `m ago`, `of`, connected/Codex Speed replies and the speed toggle.
- **#959** shared `useModalA11y()`: focus trap inside `.dsub-modal`, body scroll lock, Escape to close and focus restore. Applied to the pill modal, setup wizard, provider picker and quota popover.
- **#968** “Refresh quotas” now runs the heartbeat instead of duplicating the per-account check; legacy plugin seats are unregistered when the host registers `settings.section` after the fallback timer, removing duplicate cards.
- **#966** a mid-stream failure records `stream_error` plus a short cooldown (and persists it through `onCooldown`) instead of retrying forever with no trace; queue-only failures retry the same account once before consuming the attempt.
- **#967** expired quarantines without warm-up attempts are pruned and no longer persisted (records with attempts stay for the mandatory probe), the round-robin cursor map is capped at 128 entries, and the interval digest seeds its clock so a remount does not fire immediately.
- **#969** one source of truth for package-size limits (`scripts/pack-limits.mjs`, used by CI and the test, both with `--ignore-scripts`); the locale test reads fixtures relative to itself.
- **#965** `X-Forwarded-Proto/Host` are only trusted when `DSH_TRUST_PROXY=1`.

### Still open
- **#960** lazy pane mounting / memoized catalog / resetTick isolation.
- **#965** Claude keychain secret via stdin.
- **#966** per-apply queue instance, cascade model mapping, 401-vs-revocation policy.
- **#967** debounced quarantine persistence, warm-up DST documentation.
- **#969** peer-range collapse, mirror tree/.gitignore, runnable mirror.
- **#970** signed tags/SBOM/provenance defaults.

### Verification
- `npm test`: 1279 tests, coverage (line 93%, branch 80.5%) and pack-size gates green.

## [0.7.69] - 2026-11-04

Audit batch (#940–#971). One branch, one release.

### High
- **#940** `providerPacks` credentials are masked by `publicConfig` and restored on save, like `customVendors`.
- **#941** partial `PUT /config` merges over the live snapshot; credentials are unlinked only when `slots` is sent with `dropCredentials: true`.
- **#942** the refresh backoff error is switchable, so one token-endpoint blip rotates to another account instead of failing the call.
- **#943** a refresh captures the credential generation and discards its result if the user re-authorized meanwhile.
- **#944** quota pill/capsule read the latest props through a ref and follow model/session switches.
- **#945** the reload generation guard lives in `useRef`, so stale responses cannot overwrite edits or resurrect removed slots.
- **#946/#961** the mirror SHA is emitted only after a successful push; the step uses `pipefail`; unchanged trees reuse the mirror head.
- **#947** `engines.node >= 22.19.0`, README badges updated, and CI runs the suite on Node 22 as well as 24.

### Medium
- **#948** `/health` is same-origin gated; derived keys are cached (bounded) instead of re-running PBKDF2 per read.
- **#949** model-scoped cooldowns are forwarded and persisted.
- **#950** `webhookSecret` is volatile, so it can be saved from the panel.
- **#951** per-slot concurrency defaults to inherit; `accountMaxConcurrency` now works and `0` is rejected.
- **#952** the probe loop is single-flight, notifies once per quarantine window and uses the shared revoked duration.
- **#953** vault pull keeps the newest credential and refuses to resurrect logged-out slots (persisted tombstones).
- **#954/#955** the at-rest badge reflects the stored value; a key mismatch surfaces `DECRYPT_FAILED` instead of "logged out".
- **#956** usage, organization switch and OAuth completion use `mutateBlob` inside the serialized write queue.
- **#957** nullable forecast/wizard fields are guarded; `GET /config` failures surface an error instead of an empty form.
- **#961/#962** release ordering (npm first), dry-run/tag validation before git/env, real forbidden-path guard, source-SHA pinning, token moved out of the remote URL, cleanup step.
- **#963** `docs/SUPPLY-CHAIN.md` documents that overrides are dev-only, the Node floor and release ordering.
- **#964** coverage/lint/typecheck include `bin/`; CI runs a prod dependency audit and Node 22.
- **#971** ADR-0001/DESIGN/README refreshed (CSS route, Node floor, version).

### Partially addressed (issues stay open)
- **#958** legacy seats receive the translator; the remaining hardcoded UI strings are not all localized yet.
- **#959** wizard dialog semantics and portaled toasts; focus trap/scroll lock still missing.
- **#960** pollers pause when the document is hidden and the composer off-mode returns early; panes are still mounted eagerly and resetTick still re-renders the section.
- **#965–#970** device-request timeouts, loopback cross-site guard, `/update` GET gate, extra token formats, proxy hardening, FIFO queue eviction, timeout classifier, reset-credit status codes, client keys/opener/CSS cache/zh chunk, `ip-address` override, sharded parallel tests, updater `--ignore-scripts`, publish guards landed; the remaining sub-items in those batches are still open.

### Verification
- `npm test`: 1275 tests, coverage and pack-size gates green; suite also green on Node 22.
- Live deploy verification after release.

## [0.7.68] - 2026-11-02

### Fixed
- **#30 — sync-models dropped the live catalog**: the route flattened every catalog entry to a bare id string, which the picker merge discarded because a string has no `id`/`slug`/`name`. The route now passes objects, `rememberDynamicModels` normalizes strings and preserves display names at the single write point, and `mergeAccountCatalogs` accepts legacy string entries. The HTTP response keeps its previous id list.
- **#31 — session-header pill modal was clipped**: overlays rendered inside the header inherited its stacking context and `overflow`. Every `.dsub-modalWrap` is now portaled to `document.body` (with a fallback when `react-dom` is unavailable), which covers the pill modal, setup wizard and quota popover.

### Verification
- `npm test`: 1290 tests, coverage gates and pack-size check green.
- Live prod: sync-models returns live Grok models and the pill modal renders at viewport size.

## [0.7.67] - 2026-11-02

### Fixed
- **Env proxy at runtime**: `fetchWithPinnedDispatcher` now builds the `EnvHttpProxyAgent` itself when `NODE_USE_ENV_PROXY` is set, instead of relying on Node's startup-only flag, so webhook and Vault sync really leave through the proxy (and end-to-end tests can toggle it).
- **Gist base URL**: a trailing slash is stripped before appending `/gists`, avoiding a double slash that servers resolved to 404.
- **Webhook payload**: the outgoing body is scrubbed again in `dispatchNotification`, so an alert passed directly (not through `recordAlert`) cannot carry a secret.

### Tests
- Real-HTTP integration suite (`test/outbound-integration.test.mjs`): pinned dispatcher against a live local server, signed webhook delivery, WebDAV push/pull, same-origin redirect, Gist create/update/pull, S3 push/pull with SigV4, and both drivers through a local env proxy.
- Suite also passes on Node 22.23.4 (1270 tests).

## [0.7.66] - 2026-10-31

Security and correctness batch from the audit (13 issues).

### Fixed
- **#924 — Vault sync leaked credentials on redirect**: cross-origin redirects are now refused for authorized requests and uploads, https→http downgrades are refused, redirect method semantics follow 301/302/303/307/308, and S3 requests are re-signed for a same-origin target instead of reusing the old SigV4 signature. Webhook delivery also refuses cross-origin redirects.
- **#925 / #926 — SSRF classification**: hostnames are no longer classified by IPv6 prefix (`fcdn.example` stays public) and IPv6 is parsed into bytes, so `::`, `[::]`, mapped/compatible forms, link-local and unique-local addresses are rejected before and after DNS and on every redirect hop.
- **#927 — webhook/Vault sync on Node 24**: both now use a fetch that accepts the pinned undici dispatcher; with `NODE_USE_ENV_PROXY` the env proxy is honoured instead of being replaced by a pin.
- **#877 — secrets in errors and notifications**: redaction covers provider token prefixes, JWTs, header/query/userinfo shapes and emails at the error boundary, alerts, webhook payloads, logs and account cards. Raw upstream bodies stay capped and sanitized.
- **#883 — incomplete Vault export**: a logged-out slot is skipped, while a configured account whose credential cannot be read blocks the export, so a full remote backup is never replaced with a partial one.
- **#928 — logout vs token save race**: credential writes are serialized per ref; a save queued during logout is persisted, a logout queued after a save wins, and a failed unset surfaces an error instead of a false success.
- **#929 — queue throughput**: acquire and drain share one limit (explicit per-account, otherwise the live global value), new requests no longer jump the FIFO line, and raising a limit starts waiting work immediately.
- **#930 — session pin store**: bounded at 200 entries with LRU eviction after expired entries, with separate expiry/eviction counters.
- **#932 — zero subscription cost**: an explicit `0` is preserved through config, account view, analytics and export; ROI reports `n/a` instead of dividing by zero.
- **#933 — CSV formula injection**: formula-leading text cells are prefixed with an apostrophe; numbers and booleans keep their type.
- **#934 — export fields**: `createAccountsView` now exposes `usageAt` and `monthlyCost`, so `/usage` JSON/CSV carry the age and cost, and diagnostics reports `maxUsageAgeMs` / `staleQuota` instead of treating old quota as fresh.
- **#935 — dev dependency advisories**: `zod` 4.6.7, `fast-uri` 3.1.9 and `minimatch` 11.0.4 via overrides; `npm audit` reports 0 vulnerabilities and eslint still runs on minimatch 11.

### Docs
- `docs/OUTBOUND-SECURITY.md`: address classification, redirect contract, dispatcher/proxy behaviour, redaction formats and the CSV safety contract.

### Verification
- `npm test`: 1262 tests, coverage gates green, pack-size check OK.
- Live prod smoke: health, Codex `ping`/`check`, `image_generate` render and settings save.

## [0.7.65] - 2026-10-31

### Tests
- The `/import-local` route test read the developer's real `~/.codex/auth.json`, so a machine with a local Codex login expected 200 where a clean CI runner got 400. The test now points `HOME`/`USERPROFILE` at an empty fixture for its duration and restores them afterwards. No runtime change.

## [0.7.64] - 2026-10-30

### Fixed
- **GitHub #29 — env proxy bypassed**: with `NODE_USE_ENV_PROXY=1` and `http(s)_proxy` set, `fetchWithTimeout` still left the host directly, because the connect dispatcher used a bare `Agent` (0.7.60) and the switch to undici's own fetch skipped Node's env-proxy handling entirely (0.7.63). On a host whose direct egress is region-blocked, Codex device login rendered the QR code but failed the token exchange with `403 unsupported_country_region_territory`. The dispatcher is now an `EnvHttpProxyAgent` whenever the env contract is active, keyed by mode + connect timeout; otherwise a bare `Agent` as before.

### Verification
- Regression test runs a local HTTP proxy and asserts the request reaches the proxy, not the target, with `NODE_USE_ENV_PROXY=1`.
- `npm test`: 1220 tests; coverage gate green in CI.

## [0.7.63] - 2026-10-30

### Fixed
- **Codex requests failed instantly on Node 24**: `/ping`, `/check` and `image_generate` returned `fetch failed` in 1–2 ms for Codex while grok and antigravity worked. `fetchWithTimeout` handed a dispatcher built by the standalone undici package to Node's global fetch, which rejects it with `UND_ERR_INVALID_ARG` before opening a socket. The native fetch now goes through undici's own fetch (which accepts the dispatcher), while a fetch replaced after module load — tests, the opencode session-header patch — is left untouched.

### Verification
- Reproduced locally: `fetchWithTimeout(fetch, 'https://auth.openai.com/oauth/token', …)` failed with `UND_ERR_INVALID_ARG` in 9 ms; after the fix the same call answers 401 in ~465 ms.
- `npm test`: 1218 tests; coverage gate green in CI.

## [0.7.62] - 2026-10-30

### Fixed
- **settings save on DSH 0.2.1-rc.4**: every write from the Subscriptions settings page returned HTTP 400 `Config field "antigravityClientSecret" is not volatile`, because the adapter passed the whole parsed config to the host settings service and the host rejects an update that carries a profile-owned field. Writes now send only volatile fields; a changed profile-owned field is rejected up front with an explicit "requires a profile edit and plugin reload" instead of a host-level error, and the cached snapshot is merged from the editable subset.

### Verification
- Live check on the production web instance (host 0.2.1-rc.4, plugin 0.7.61): cold start and Settings → Subscriptions render without console errors or duplicate slot registration; all panes load, including the lazy chunk panels.
- `npm test`: 1217 tests; coverage gate (80% branches) green.

## [0.7.61] - 2026-10-30

### Fixed
- **GitHub #28**: the `subscriptions-codex` web-search provider always failed with HTTP 400. The Codex backend rejects a non-streaming `/backend-api/codex/responses` call (`Store must be set to false`, then `Stream must be set to true`). The provider now posts to the standalone `/alpha/search` endpoint with the `command`/`settings` request shape, and `normalizeCodexSearch` maps the returned `{ output, results }` — stripping U+E200…U+E201 citation markers, keeping only https `text_result` sources, deduped and capped at 50, with title and snippet. Legacy `{ output: [...] }` and `output_text` payloads keep the previous mapping.

### Verification
- `npm test`: 1137 tests; targets the URL, request body and alpha payload mapping; coverage 89.4/77.0/82.6; pack-size OK.

## [0.7.60] - 2026-10-30

### Added
- **namespaced routes (opt-in)**: `namespacedRoutes` registers `subscriptions-<vendor>` and wraps the adapter, so this plugin and another subscription plugin can serve models side by side instead of one being skipped by the claim guard. Off by default; bare vendor ids stay the default behaviour for existing installs.
- **scheduled morning warm-up**: `warmupAt: "HH:MM"` (local time) refreshes tokens and probes every configured account once a day, ahead of the first turn. The schedule always targets the next occurrence; empty disables it.
- **update rollback**: a failed update now reinstalls the version that was in the profile before the attempt. The 503 response carries `rollback: "restored" | "failed"`, so the UI can never claim a rollback that did not happen.

### Verification
- `npm test`: eslint + typecheck clean; 1100 tests; coverage 89.16/75.67/82.08; pack-size OK.

## [0.7.59] - 2026-10-30

### Fixed
- **#901**: DSH 0.2.1-rc.5 declares `tool.call.images` from its own read_image toolview and rejects a second declaration, so the two generated-media toolviews logged the duplicate-slot error twice per cold start. Our entries no longer declare that child slot and no longer dispatch it; the row renders durable attachments through its own `loadImage` prop.
- **#901**: `image_generate` now returns attachment refs as structured tool output (`attachments` -> `{type:'image', attachment}` blocks) instead of an `Attachment: [object Object]` text line, so images reach both the transcript and the model.
- **#901**: the four `@deepseek-ai/dsh-*` peers accept every 0.2.1 build (`^0.2.1-0`), including alpha.1-alpha.5 and rc.1, not only rc.2 and above.

### Changed
- **bundle**: the Simplified Chinese dictionary (23 KB) moved to the lazy `lib/client.zh.js` chunk loaded through `require.async`, the same mechanism as `client.panels.js`. `lib/client.js` drops from 253132 B to 235212 B (~20 KB of headroom below the 250 KiB store threshold).
- **repo**: `.gitattributes` pins LF, so the Windows checkout no longer reports the shell scripts as modified purely from CRLF conversion.
- **tests**: repo-wide walkers and the pack check use `fileURLToPath` and a Windows-safe npm spawn, so the same assertions run on Windows and Linux.
- **coverage**: new tests for accounts view, usage export, coexistence, OAuth callbacks, quarantine and Codex web search; branch coverage 74.61 -> 75.80 and the CI threshold 70 -> 75.

### Verification
- Full `npm test`: 1091/1091; coverage 89.03/75.80/81.92; pack-size OK (largest file 235212 B).

## [0.7.58] - 2026-10-29

### Fixed
- **#881**: releasing a slot now decrements the active count and drains waiters only while `active < min(global, waiter) maxConcurrency`. Lowering concurrency from 2 to 1 with two in-flight requests no longer starts a third request when the first finishes.
- **#875/#888**: vault sync no longer uses automatic redirect following. Every WebDAV/Gist/S3 request sets `redirect: 'manual'`, re-validates the target host, resolves and pins the new address per hop, and stops after 5 hops.

### Verification
- Full `npm test`: 1064/1064; coverage 88.70/74.65/81.36; pack-size OK.

## [0.7.57] - 2026-10-29

### Fixed
- **#875/#888**: outbound webhook and vault-sync requests now pin the validated DNS address with an undici dispatcher, so a second DNS answer cannot rebind the connection to a private host.
- **#877**: JSON error bodies such as `{"access_token":"..."}` are now redacted; the previous regex had a bad backreference and skipped quoted values.
- **#880**: logout now marks the ref as clearing before the unset, and `saveBlob` drops writes while a logout owns the ref, preventing a racing save from recreating the credential. The marker is rolled back if unset fails.
- **#881**: a lower per-request or global `maxQueueSize` now trims existing waiters immediately instead of letting the old backlog start extra requests.
- **#882**: `enableQueue:false` now fails fast with `QUEUE_OVERFLOW` when the active limit is reached; it no longer returns a no-op release that bypasses concurrency limiting. Live queue settings are re-applied on configuration changes.

### Verification
- Full `npm test`: 1061/1061; coverage 88.57/74.49/81.33; pack-size OK.

## [0.7.56] - 2026-10-29

### Changed
- **#892**: replaced 114 comment-only silent `catch` blocks with the shared `ignoreError(label, err)` collector (100 server + 14 client). The collector keeps a bounded 100-entry ring buffer, forwards to the plugin debug logger, and exposes `ignoredErrors` in the diagnostics report. Deliberate parse/URL fallbacks that must return a value remain explicit. Added `test/catch-audit.test.mjs` so new silent comment-only catches fail CI.

### Verification
- Full `npm test`: 1055/1055; coverage 88.47/74.27/81.32; pack-size OK (client 252968 B).

## [0.7.55] - 2026-10-29

### Changed
- **#890**: completed the module split — `lib/accounts.js` is now 559 lines; account normalization/config moved to `accounts-config.js` and `describeRef` to `accounts-describe.js`. Largest production module is now `messages.js` at 589 lines; every route/facade module is below 600.

### Verification
- Full `npm test`: 1052/1052; coverage 88.50/74.46/81.27; pack-size OK (client 252284 B).

## [0.7.54] - 2026-10-29

### Changed
- **#889**: removed production helpers that had no caller (`resolveIndependentEntry`, `createUsageLoader`, `accountDashboard`, `modelEditor`, `normalizeWebSearchResult`, tier/tool-policy helpers); `shouldBypassProxy` and `webSearchRetryDelay` remain because the server uses them.
- **#890**: split oversized modules: `routes/status.js` → `routes/status.js` + `routes/status-extras.js`; vault transfer routes moved from `routes/accounts.js` to `routes/vault.js`; background loops and Codex web search moved out of `index.js`; accounts helpers moved to `accounts-config.js`.
- **#891**: added method/origin/parse coverage for packs, metrics, status extras and OAuth routes.
- **#893**: reduced `lib/client.js` from 255046 B to 252284 B by removing generated comments/blank lines while preserving the #839 test markers; pack check now has ~3.7 KB of warning headroom.

### Verification
- Full `npm test`: 1052/1052; global coverage 88.53/74.34/81.26; pack-size OK.

## [0.7.53] - 2026-10-29

### Fixed
- **#878**: snapshot writes now fail loudly and roll back in-memory state when the disk write fails instead of losing the snapshot after restart.
- **#879**: pre-pull snapshots now include credential blobs; restoring a snapshot writes credentials back alongside slots.
- **#880**: logout now returns an error when credential deletion fails instead of reporting false success.
- **#883**: vault export/sync aborts on unreadable or missing configured credentials instead of silently producing an incomplete vault.
- **#884**: WebDAV/Gist/S3 sync requests and response reads have a configurable `vaultSyncTimeoutMs` (default 30s) and propagate cancellation.
- **#885**: diagnostic wizard refreshes tokens through `store.ensureFresh`, preserving the standard lock/save path and refreshed tokens.
- **#881**: lowering `maxQueueSize` or disabling the queue now rejects excess waiters instead of retaining an over-limit backlog.
- **#882**: `enableQueue`, `queueTimeoutMs`, and `maxQueueSize` are now passed from live config into every rotation request.

### Verification
- Full `npm test`: 1057/1057; pack-size OK (client 255046 B).

## [0.7.52] - 2026-10-29

### Security
- **#875/#888**: webhook and vault-sync outbound targets now reject IPv4-mapped IPv6/private hosts, resolve DNS before fetch, and prevent redirects into private networks.
- **#877**: provider error bodies are sanitized before they reach logs, alerts, webhooks, or diagnostics.
- **#876/#886/#887**: updated `undici` to 8.12.3 and pinned transitive `ip-address` to 10.7.5; `npm audit --omit=dev` is clean.

### Verification
- Full `npm test`: 1049/1049; pack-size OK (client 255046 B); `npm audit --omit=dev` clean.

## [0.7.51] - 2026-10-28

### Added
- **#801**: inline media row for `image_generate`/`video_generate` via `tool.call.toolview`, rendering attachment images and video URLs.
- **#801**: video generation validates duration/aspect/resolution/image-to-video, polls asynchronously with bounded backoff and reports failures explicitly.

### Verification
- Full `npm test` green; coverage 87.72/74.29/81.22; client 255046 B; pack-size OK.

## [0.7.50] - 2026-10-28

### Added
- **#789**: dashboard heatmap is now per account and model, using 24 hourly buckets from request history.
- **#801**: generated images are also stored through the host attachment service and returned as attachment refs.

### Verification
- Full `npm test` green; coverage 87.81/74.12/81.18; client 254413 B; pack-size OK.

## [0.7.49] - 2026-10-28

### Added
- **#802**: composer Speed toggle in `conversation.input.right`, per-session `/speed`, `/fast`, subagent default precedence, and explicit `FAST_UNSUPPORTED` for models without a fast tier.
- **#789**: dashboard compact mode now hides per-account quota/usage detail.

### Verification
- Full `npm test` green; coverage 87.53/74.18/81.23; client 254413 B; pack-size OK.

## [0.7.48] - 2026-10-28

### Added
- **#802**: per-session Speed now resolves explicit child → subagent default → session mode, and subagent speed comes from `codexSubagentSpeed`.
- **#823**: Claude token refresh writes back to macOS Keychain only when the stored access token still matches the refreshed one.
- **#801**: `image_generate` accepts 1–5 validated `referenceImages` and forwards them to GPT/Grok image bodies.

### Verification
- Full `npm test` green; coverage 87.82/74.27/81.21; pack-size OK.

## [0.7.47] - 2026-10-28

### Added
- **#826**: Antigravity family-specific reasoning budgets (Claude/GPT-OSS/Gemini), effort validation and maxTokens guard; tool schemas expand local `$ref`, reject remote/cyclic refs and widen unions.
- **#823**: macOS Claude Keychain reader for discovery/import, corrupt-blob validation, CLI-newer merge and guarded write-back helper.
- **#801**: reference-image validation (1–5, no duplicates/empty) and GPT/Grok edit request builders.

### Verification
- Full `npm test` green; coverage 87.72/74.33/81.31; pack-size OK.

## [0.7.46] - 2026-10-28

### Added
- **#807**: model editor can override display name, context window, reasoning effort and visibility, with Save/Cancel and reset.
- **#789**: dashboard heatmap for the last 24h (analytics hourly buckets) and compact-mode control.

### Verification
- Full `npm test` green; coverage 87.84/74.23/81.10; client 253937 B; pack-size OK.

## [0.7.45] - 2026-10-28

### Added
- **#812**: new Dashboard tab with per-account cards, lazy usage loading, in-flight dedupe and stale response drop.
- **#807**: dashboard includes searchable model list with discovered/shown counters and bounded 40-row rendering.
- **#802**: subagent Speed selector (Standard/Fast) in the dashboard, persisted to config.
- **#789**: per-provider dashboard with risk/quota/name sorting, health state and quota/request/error cards.

### Verification
- Full `npm test` green; coverage 87.77/74.25/81.10; client 253663 B; pack-size OK.

## [0.7.44] - 2026-10-28

### Added
- **#796**: per-account `independentEntry`/`independentAlias`; independent picker rows bind to the stable ref and never fall back.
- **#789**: dashboard aggregation with risk sort, quota runway, error count and p95 latency.
- **#807**: searchable model editor with override counters and bounded row rendering.
- **#812**: usage loader with per-account in-flight dedupe, stale-drop and removed-account cleanup.
- **#802**: speed precedence child → subagent → session, with explicit fast-tier errors.

### Verification
- Full `npm test` green; global coverage 87.71/74.20/81.10; pack-size OK.

## [0.7.43] - 2026-10-28

### Tests
- **#837**: added account-route branch tests; `lib/routes/accounts.js` coverage is 90.96%.
- **#837**: added message-adapter cases for tool-call aliases and orphan reconciliation; `lib/messages.js` coverage is 93.38%.
- Global coverage is 87.44% lines / 74.23% branches / 80.80% functions.

## [0.7.42] - 2026-10-28

### Added
- **#798**: npm metadata resolver for Codex/Claude client versions with local-CLI and built-in fallback, 6h cache, config override, and a source badge in Settings.
- **#815**: Codex subscription search registered through the host `web` seam as `subscriptions-codex`, with citations, retry policy and bounded text.

### Changed
- **#816**: tool-call IDs (including `toolUseId`) and settings RPC results now go through one compatibility layer; unsupported settings APIs raise `DSH_HOST_INCOMPATIBLE`.

### Verification
- Full `npm test` green; coverage gates pass; pack-size OK (client 251588 B).

## [0.7.41] - 2026-10-28

### Fixed
- **#803**: `proxyBypass` is now applied by the real per-account fetch path; matching hosts go direct while other requests keep the proxy.
- Accounts advanced settings expose a comma-separated proxy-bypass field; slot normalization and account views preserve it.

### Verification
- Full `npm test`: 1006/1006; coverage gates pass; pack-size OK (client 250939 B).

## [0.7.40] - 2026-10-28

### Added
- **#803**: per-account `proxyBypass` config, host/domain bypass matching and proxy-vs-provider connectivity classification.
- **#817**: validated named tiers with isolated member selection and no cross-tier fallback.
- **#832**: frozen session tool-policy snapshots with session lookup.
- **#834**: explicit Claude `cli-synced` vs `standalone` modes and Keychain write ownership guard.
- **#815**: Codex web-search result normalization with citations, bounded text and retry-delay policy.

### Verification
- Full `npm test`: 1006/1006; coverage gates pass; pack-size OK.

## [0.7.39] - 2026-10-28

### Added
- **#787**: true per-pool round-robin cursor, lowest-latency strategy by local telemetry, and trace decision reasons (`round_robin`, latency ordering).
- **#788**: provider-scoped `modelAccountRules` glob rules; first match wins, rule account is preferred, unavailable rule accounts fall back to the normal pool.
- **#798**: client-version resolver with config/npm/local/fallback precedence and TTL cache helpers.
- **#816**: centralized compat aliases for tool-call ids, RPC result shapes and unsupported-host errors.
- **#837**: Node coverage is part of `npm test` with global thresholds (lines 85, branches 70, functions 75); CI now fails below them.

### Verification
- Full `npm test`: 1001/1001; coverage gates pass; pack-size OK (client 250268 B).

## [0.7.38] - 2026-10-28

### Fixed
- **GitHub #27**: Grok model resolution no longer treats a failed CLI metadata fetch as a capability verdict. The resolution path uses the per-account last-known-good catalog and does not perform a live metadata fetch on every request.
- The CLI catalog cache keeps the previous snapshot on transport failure or empty response, and grok-4.x gets a conservative high/medium/low reasoning fallback when metadata is unavailable.
- Streaming and resolution now share the same fallback, so an explicit effort no longer silently disappears.

### Verification
- Full `npm test`: 995/995; pack-size OK.
- Regression covers unreachable CLI metadata and the grok-4.x heuristic.

## [0.7.37] - 2026-10-28

### Added
- **#822**: media failure taxonomy and retry policy; ambiguous post-submit failures are never retried.
- **#800**: conservative media-pool account selection with default preference and cooldown/quota/disabled filtering.
- **#809**: per-provider tool policy config (`toolPolicies`) and allow checks.
- **#835/#836**: safe provider icon URL resolution with initials fallback and URL allowlisting.

### Verification
- Full `npm test`: 993/993; pack-size OK (client 250268 B).

## [0.7.36] - 2026-10-28

### Added
- **#790**: per-provider batch Check all / Refresh quotas / Import all CLI with bounded concurrency (2), live progress and cancel.
- **#791**: Vision / Tools / Thinking capability badges on account cards.
- **#794**: account reorder with up/down controls; order persists through Save.
- **#793**: copy account ref quick action alongside existing pause/reset/check actions.
- **#808**: reset-credit panel already exposes expiry, confirmation and refresh; covered by the existing flow.

### Verification
- Full `npm test`: 989/989; pack-size OK (client 250268 B).

## [0.7.35] - 2026-10-28

### Changed
- Refactored the client bundle: Vault snapshots, provider packs, source chain and webhook test panels now load on demand from `lib/client.panels.js` via `require.async` and React.lazy.
- Main client bundle dropped from 255971 B to 245247 B, restoring headroom for UI work while keeping the 256000 B practical gate.

### Verification
- Full `npm test`: 988/988; pack-size OK (main client 245247 B, panel chunk 11554 B).
- No behavior change intended; panel tests read both bundles.

## [0.7.34] - 2026-10-28

### Added
- **#792**: proactive quota guard is wired through config/routing; opt-in self-heal timer probes cooling accounts and clears cooldown on success.
- **#810**: prompt-cache TTL/affinity is wired through config, `lastUsedAt`, routing scores and trace.
- **#820**: plugin HTTP calls use a per-address connect floor from config/env without lowering larger values.
- **#824**: opaque replay state is enveloped by provider/account/model, stripped on mismatch and preserved for legacy histories.
- **#838**: Settings terminology normalized from vendor to provider.

### Verification
- Full `npm test`: 988/988; pack-size OK (client 255972 B).

## [0.7.33] - 2026-10-28

### Added
- **#813**: routing now rejects accounts whose per-account catalog does not contain the requested model (`model_not_in_account_catalog`), while unknown/empty catalogs remain permissive.
- **#792**: opt-in proactive quota guard with remaining/low and zero states before a request.
- **#810**: prompt-cache affinity scoring helper with configurable TTL and cache-expired states.
- **#820**: connect-attempt timeout normalization with a 1.5s floor while preserving larger host values.
- **#824**: hashed provider/account/model replay envelope helpers; mismatched envelopes are not sent and legacy histories remain compatible.

### Verification
- Full `npm test`: 986/986; pack-size OK.
- New tests cover catalog membership, cache TTL, timeout floor, replay match/mismatch/legacy and proactive quota.

## [0.7.32] - 2026-10-28

### Fixed
- **#827**: corrupt/empty credentials are marked unusable per account instead of breaking status/list reads; errors stay token-free.
- **#818**: aliases resolve to stable refs, so renaming a label does not change credential identity.
- **#831**: duplicate provider identities are detected and exposed as `duplicateOf`; unknown identities are never merged.
- **#806**: refresh lineage guard and versioned writes are covered; stale writes cannot overwrite newer credentials.
- **#833**: deterministic host-proxy vs plugin-proxy precedence helper with conflict detection.

### Verification
- Full `npm test`: 981/981; pack-size OK.
- New tests cover credential state, identity keys, alias resolution, refresh lineage and proxy precedence.

## [0.7.31] - 2026-10-28

### Added
- **#804**: per-model display-name editor with Reset; names are presentation-only and persist in config.
- **#819**: Settings draft now has an explicit Cancel, dirty indicator and beforeunload guard; Save failure keeps the draft.
- **#805**: Accounts cards show remaining quota per account (not only the aggregate).
- **#828**: model rows expose and display catalog source (`live`/`cached`/`builtin`) as a badge.

### Verification
- Full `npm test`: 976/976; pack-size OK (client 255963 B).
- New test covers catalog source attribution.

## [0.7.30] - 2026-10-28

### Added
- **#829**: per-provider default account marker (★), separate from pool participation.
- **#830**: global automatic-pool kill switch and a separate media-pool switch. Off uses only the default account with no silent fallback.
- **#811**: `quota-aware` balancing strategy using remaining quota, reset time and urgency; default account wins within a small urgency tolerance. Trace includes urgency/default info.
- **#825**: pool-scoped earliest recovery ETA/reason attached to exhausted-pool errors and trace.
- **#814**: model-scoped cooldowns for Claude/Antigravity quota failures; auth/account-wide failures still block the whole account. Trace distinguishes `model_cooldown`.

### Verification
- Full `npm test`: 975/975; pack-size OK (client 251221 B).
- New tests cover default selection, kill switch/no fallback, urgency/default ordering, pool ETA and model-scope cooldown matrix.

## [0.7.29] - 2026-10-28

### Added
- **#797**: model catalogs are kept per account; the picker merges the account-specific snapshots and preserves which accounts can see each model.
- **#799**: startup + hourly catalog refresh with a five-minute per-account freshness guard and last-known-good retention; failures never clear the picker.
- **#828**: an empty or broken live catalog falls back to cached or built-in models instead of dropping the provider.
- **#821**: explicit `all / selected / none` allowlist modes with mode labels in Accounts.
- **#839**: search inside the account model allowlist, filtered Select all/none and shown/selected/total counters.

### Verification
- Full `npm test`: 970/970; pack-size OK (client 248617 B).
- New tests cover live/cached/builtin resolution, freshness, per-account merge attribution and the three allowlist modes.

## [0.7.28] - 2026-10-28

### Changed
- Release order is now strict: full quality gate → Gitea Release → GitHub mirror → npm → GitHub Release → automatic WEB deploy. A failed step before Gitea Release prevents it from being created; a failed Gitea Release prevents GitHub/npm/deploy.

### Verification
- Strict pipeline validated on `v0.7.27`; Gitea Release API tested against the existing tag.

## [0.7.27] - 2026-10-28

### Changed
- Release is now a single strict pipeline: the tag must be on `main`, the full quality gate and four parallel runs must pass, the GitHub mirror is updated before npm, and WEB deploy runs automatically only after npm + GitHub Release succeed.
- Manual **Deploy WEB** is now a rollback path and refuses versions without a final GitHub Release.

### Verification
- Strict workflow validated on PR #850; release and deploy smoke-tested with the 0.7.27 tag.

## [0.7.26] - 2026-10-28

### Added
- **#795**: account-scoped pool participation. Each slot now has `poolEnabled` (default true) and an optional `poolModels` allowlist. Absent means all current and future models; empty means no model routing; an explicit list allows only those ids. Selection applies the filter before quota tiers, weighting and session pinning, and trace evaluations report `pool_disabled` / `model_not_allowed`.
- Accounts → Advanced slot settings now exposes the pool toggle and a model list with Automatic / Select all / None.

### Verification
- Full `npm test`: 966/966; pack-size OK (client 246520 B).
- Tests cover absent/empty/explicit allowlists, disabled pool, trace reasons, config round-trip, store mapping and stream model propagation.

## [0.7.25] - 2026-10-28

### Added
- **#839**: the Models catalog now supports case-insensitive search by id, name, alias and provider; sorting by name, provider, context window or availability; total/matched/shown/hidden counters; and incremental "Show more"/"Show all" rendering. Search and sort keep the same selected catalog rows and do not mutate the source list.

### Verification
- Full `npm test`: 958/958; pack-size OK (client 241375 B).
- New tests cover filtering, all sort modes, stable/non-mutating ordering and counters over 120 rows.

## [0.7.24] - 2026-10-27

### Fixed
- **GitHub #26**: DSH Desktop validates `dsh-app://app`, then strips `Origin`, `Referer` and `Sec-Fetch-Site` before forwarding. Mutating requests on loopback that carry the shell's `dsh-auth-*` session cookie are now accepted as shell-forwarded; all other origin, cross-site and host checks remain unchanged.

### Verification
- Full `npm test`: 955/955; pack-size OK.
- Regression test covers desktop cookie + loopback, missing/wrong cookie, non-loopback peer, cross-site and mismatched origin.

## [0.7.23] - 2026-10-27

### Changed
- CI/CD now runs in Gitea: PR quality gate, four parallel test runs, tag-driven release, npm publish and GitHub mirror.
- Added a manual **Deploy WEB** workflow that validates the published version, deploys it to 111 over SSH, restarts `dsh-web` and waits for the health endpoint.

### Verification
- Full `npm test`: 954/954; preflight FAIL=0; four parallel runs green.
- Deploy workflow verified against `0.7.22`; WEB health reports `0.7.22`.

## [0.7.22] - 2026-10-23

### Fixed
- **PR #21 (@miztizm)**: Anthropic payloads no longer send `temperature` while thinking is enabled, never emit empty text blocks, and place the cache breakpoint only on a block that can carry it. Persistent billing statuses are announced once and re-armed when cleared.
- **PR #22 (@miztizm)**: error toasts are rate-limited per message and auto-dismiss after 12 s.
- **PR #23 (@miztizm)**: Claude CLI import reads the dotted `~/.claude/.credentials.json` first, with the undotted file as fallback and the real source path in `discover-local`.
- **PR #24 (@miztizm)**: Subscription Hub provider rows are keyboard-accessible controls and open Settings → Subscriptions.
- **PR #25 (@miztizm)**: config polling retries once and host-down toasts are throttled to once per two minutes.

### Verification
- Full `npm test`: 954/954; preflight FAIL=0; client 235667 B.

## [0.7.21] - 2026-10-23

### Fixed
- **GitHub #20**: Claude models now declare `inputModalities: ['text','image']` for built-in, configured and remotely discovered models, so DSH's `read_image` gate accepts the route.
- Durable image blocks `{type:'image', attachment}` are resolved through the host `attachments` service before request serialization and converted to Anthropic base64 blocks.
- `anthropicPayload()` now preserves images inside `role: 'tool'` results as `tool_result` content blocks instead of flattening them to text.

### Verification
- Deterministic #20 tests: modality advertisement, attachment resolution, tool-result image block.
- Full `npm test`: 949/949; preflight FAIL=0.

## [0.7.20] - 2026-10-23

### Fixed
- **GitHub #19**: `QuotaCapsule` no longer violates the Rules of Hooks. The popover `useEffect` moved above the conditional `return null`, so the hook count stays constant when config resolves or the widget is disabled.
- Added a static regression test that fails if any hook appears after the component's early return.

### Verification
- Full `npm test`; `dsh-plugin-preflight` FAIL=0.

## [0.7.19] - 2026-10-22

### Security
- **#782**: every mutating route now requires an explicit `Origin` or `Referer` matching `Host`; a loopback socket alone is no longer trusted, closing the LAN/Tailscale bridge write path.

### Fixed
- **#776**: one `numberOrNull` (null/undefined/empty string -> null); missing quota values no longer become 0% or 100%.
- **#777**: #322 tests keep the event loop alive, loopback tests use ephemeral ports, SSE #450 timing has a parallel-safe margin.
- **#778**: `npm test` now fails when any packed file exceeds 262 144 B and warns above 256 000 B.
- **#780**: DESIGN.md marks the 2026-09-10 settings decision as superseded by 2026-10-21.
- **#781**: removed `pnpm-lock.yaml`, synced the legacy DEV root, and removed test-only exports from production modules.

### Docs
- **#779**: documented all external HTTP API routes in README.md, README.ru.md and README.zh.md.

### Verification
- `npm test`: 945/945, cancelled 0.
- Four concurrent `npm test` runs: all exit 0.
- `dsh-plugin-preflight`: FAIL=0, no dead-export warning.

## [0.7.18] - 2026-10-22

### Fixed
- **#18**: subscription-native `image_generate`, `x_search`, `web_search` and `video_generate` are now **opt-in** (`nativeTools: true` or `DSH_SUBSCRIPTIONS_NATIVE_TOOLS=1`). They no longer shadow required builtin tools during boot, so `dsh-image-generation` cannot abort startup.
- Registration now also skips names already present in `ctx.tools` before calling `register`.

### Verification
- Full `npm test`: 941/941.
- `dsh-plugin-preflight`: FAIL=0.

## [0.7.17] - 2026-10-22

### Fixed
- Status header now localizes the host-latency text instead of hardcoding `Host online (... ms)`.
- Provider count now uses the localized `subsPoolTitle` label instead of `Pool: N accounts`.
- Russian UI remaining labels are covered by `dsh-russian-lang` 0.4.5 (`subsLogged`, `runSmoke`).

### Verification
- Full `npm test` pass; `dsh-plugin-preflight` FAIL=0.
- WEB 111 and Desktop updated to 0.7.17.

## [0.7.16] - 2026-10-21

### Fixed
- Settings tabs now filter panes correctly: `data-tab` is on the real root, nested groups are filtered, and Overview/Accounts hide the settings container (#770).
- Peer ranges accept DSH `0.2.1-rc.2` for credentials, host-webserver, llm and settings (#771).

### Verification
- Full `npm test`: 939/939 pass.
- `dsh-plugin-preflight`: FAIL=0.
- WEB 111 and Desktop both on DSH 0.2.1-rc.2; health/CSS verified.
## [0.7.15] - 2026-10-21

### Changed
- Settings split into Overview / Accounts / Routing / Models / Vault / Notifications / Advanced panes (#767).
- The overloaded groupRotation was split into display, sources, packs, vault and notification groups; header, Add provider, picker and save footer stay visible on every tab.

### Verification
- Full `npm test`: 938/938 pass.
- `dsh-plugin-preflight`: FAIL=0.
## [0.7.14] - 2026-10-21

### Changed
- Settings now render as a full `settings.section` page on DSH 0.2, with the legacy `plugins.item`/row seats kept as fallback (#764).
- All setting groups are collapsed by default; the status/action header stays visible.
- Add provider opens a searchable modal picker instead of an inline gallery.
- Client CSS moved to `lib/client.css` and served from `/dsh-subscriptions/client.css`; `client.js` is now 232 KB.

### Verification
- Full `npm test`: 937/937 pass.
- `dsh-plugin-preflight`: FAIL=0.
- Pack: 121 files, client.js 232 348 B, client.css 25 319 B.
## [0.7.13] - 2026-10-21

### Fixed
- Add provider gallery: clicking ChatGPT Codex (or any hidden provider) now immediately reveals its slot and Connect button instead of silently adding an invisible blank slot (#761).

### Verification
- Full `npm test`: 934/934 pass.
- `dsh-plugin-preflight`: FAIL=0.
- client.js 255 985 B.
## [0.7.12] - 2026-10-21

### Fixed
- Per-device pre-pull snapshots now restore with the key recorded at capture time; legacy snapshots fall back to the base key (#754).
- `/health` probes the actual Ollama endpoint instead of treating `ollamaFallback` as availability, and no longer performs a full account view per request (#755).
- `/oauth/headless-info` requires same-origin/loopback and rejects non-http(s) URLs; query host/user are ignored (#756).
- `npm run typecheck` is green and runs as part of `npm test` (#757).
- New Sources/packs/snapshots/webhook UI strings use en/zh locale keys (#758).

### Verification
- Full `npm test`: 933/933 pass (includes typecheck).
- `dsh-plugin-preflight`: FAIL=0.
- `npm pack`: client.js 255 965 B (below 256 000 practical threshold).
## [0.7.11] - 2026-10-21

### Added
- Per-device vault keys: stable device id, derived passphrase, device-suffixed WebDAV/Gist/S3 objects, legacy shared vault fallback (#749).
- `dsh-subscriptions tui [--once]`: ANSI dashboard with health, accounts, sources and vault snapshots; r refresh, q quit (#750).
- `webhookFormat: native | notify` with dsh-plugin-notify compatible `{kind,title,sessionId,summary,reason}` payloads (#751).

### Verification
- Full `npm test`: 926/926 pass.
- `dsh-plugin-preflight`: FAIL=0.
## [0.7.10] - 2026-10-21

### Added
- Prometheus `GET /dsh-subscriptions/metrics`: configured/usage/cooldown gauges, selected source, request and alert counters (#744).
- Source-aware `/health`: connected accounts, key-rotation, Ollama, webhook, snapshots; `healthy|degraded` (#745).
- `/diagnostics` includes source chain and vault snapshot stats; `doctor` prints snapshots (#746).

### Verification
- Full `npm test`: 919/919 pass.
- `dsh-plugin-preflight`: FAIL=0.
## [0.7.9] - 2026-10-21

### Added
- Durable vault snapshots at `DSH_HOME/storages/dsh-subscriptions/vault-snapshots.json` (temp+rename, 0600, corrupt-file tolerant) (#739).
- 2MB byte budget with oldest-first eviction and `stats()` (#740).
- Snapshot stats in `/vault/snapshots`, CLI `vault status`, and the settings panel (#741).

### Verification
- Full `npm test`: 915/915 pass.
- `dsh-plugin-preflight`: FAIL=0.
## [0.7.8] - 2026-10-21

### Added
- Bounded encrypted vault snapshot store; every pull captures a `pre-pull` snapshot (#734).
- GET/POST `/vault/snapshots` and POST `/vault/snapshots/restore` with revision/CAS (#735).
- CLI `vault snapshots`, `vault snapshot [label]`, `vault restore <id>` (#735).
- Vault snapshots settings panel with create/restore (#736).

### Verification
- Full `npm test`: 912/912 pass.
- `dsh-plugin-preflight`: FAIL=0.
## [0.7.7] - 2026-10-21

### Security
- Webhook URLs reject userinfo, non-http(s) schemes and loopback/private/link-local/CGNAT hosts by default; `webhookAllowPrivate` is the explicit opt-in (#729).

### Added
- POST `/dsh-subscriptions/webhook/test` and a Send test button with delivered/failed feedback (#730).
- Quota widget candidate popover: source availability, cooldown and healthy-key counts, plus Open settings (#731).

### Verification
- Full `npm test`: 907/907 pass.
- `dsh-plugin-preflight`: FAIL=0.
## [0.7.6] - 2026-10-21

### Added
- Provider packs settings panel: list, paste JSON, server-side validation, revisioned save and masked export (#724).
- Webhook URL, Webhook secret and Digest interval fields in settings (#725).

### Fixed
- Restored the expiry warning hint after the notification fields landed (#725).

### Performance
- Key-rotation status reads use a 10s TTL cache with in-flight de-duplication and an explicit bypass (#726).

### Verification
- Full `npm test`: 902/902 pass.
- `dsh-plugin-preflight`: FAIL=0.
## [0.7.5] - 2026-10-21

### Fixed
- `/dsh-subscriptions/sources` read a non-existent `hasToken` field, so every OAuth account was reported unavailable and no source was selected. It now reads `configured` (#709, #716).

### Verification
- Full `npm test`: 892/892 pass.
- `dsh-plugin-preflight`: FAIL=0.
## [0.7.4] - 2026-10-21

### Added
- Read-only `dsh-key-rotation` bridge and `GET /dsh-subscriptions/sources`: OAuth → API key → Ollama, health/cooldown, no key values and no duplicate rotation (#709).
- Sources panel in Subscriptions settings (#713).
- `sources` CLI command with `--json` (#714).
- Source badge in the floating/docked quota widget (#715).
- `config` and `set <dot.path> <value>` CLI commands with revision/CAS (#710).

### Fixed
- Floating quota widget now persists its position across reloads (#711).

### Verification
- Full `npm test`: 891/891 pass.
- `dsh-plugin-preflight`: FAIL=0.
## [0.7.3] - 2026-10-21

### Added
- DSH market metadata (bilingual name/description, category, tags, default providers) and a repeatable listing checklist (#693).
- Data-only provider pack SDK: `normalizeVendorPack`/`registerVendorPack`, `providerPacks` config and docs; no eight-file vendor edit (#694).
- Headless/remote `dsh-subscriptions` CLI (`status`, `usage --csv`, `fast`), overlay example and docs (#695).
- Floating/docked quota capsule with off/docked/floating modes and pointer dragging (#688).
- Vault v2: conflict-reporting slot merge, provider allowlist for selective sync, encrypted snapshots/restore (#691).
- Signed (`x-dsh-signature`) and retrying webhook delivery with 24h notification digest (#696).

### Changed
- Key ownership is explicit: `dsh-key-rotation` owns API-key pools and cooldowns; this plugin owns OAuth subscriptions. No duplicate rotation (#689).

### Verification
- Full `npm test`: 880/880 pass.
- `dsh-plugin-preflight`: FAIL=0.
## [0.7.2] - 2026-10-21

### Fixed
- Native tools declare the host-required output schema/render (#683).
- Duplicate tool names owned by other DSH plugins no longer abort activation (#683).

### Packaging
- 0.7.0 and 0.7.1 were tagged but not published: 0.7.0 failed the tool output contract, 0.7.1 hit duplicate x_search. 0.7.2 is the first working 0.7.x npm release.

### Verification
- Full `npm test`: 869/869 pass.
- `dsh-plugin-preflight`: FAIL=0.

## [0.7.1] - 2026-10-21

### Fixed
- Native tools now declare the host-required output { schema, render }; 0.7.0 failed to activate with "tool image_generate must declare output" (#683).

### Added
- read-only /usage with accounts and calls, JSON or CSV, including quota source, age, reset and health (#687).
- modelPlans and plan-aware picker filtering, with plan metadata on models (#690).
- credential-free route/billing/quota-confidence report in /diagnostics (#692).

### Packaging
- 0.7.0 was tagged but never published to npm because the tool contract prevented activation. Use 0.7.1.

### Verification
- Full `npm test`: 868/868 pass.
- `dsh-plugin-preflight`: FAIL=0.

## [0.7.0] - 2026-10-21

### DSH-native Parity
- Per-model display names, hidden models, context-window overrides and reasoning defaults; session-scoped Codex Speed with /fast (#681).
- Composer quota follows the provider of the current model and can be hidden from the status bar (#682).
- Native tools: image_generate (saved workspace files), x_search, web_search and video_generate submit (#683).
- Rate-limit waits use only a disclosed reset; retryAfterMs/resetAt flow to dsh-llm-retry with a bounded max wait (#684).
- Settings show connected providers first, hide the rest behind Add provider, and expose VIP/Pro/tags/weight/queue per slot (#685).
- Conflicting DSH subscription plugins are detected, logged and exposed in /diagnostics (#686).

### Behavior changes
- A 429 without a disclosed reset no longer parks the account for a guessed 2-24h vendor window; local backoff applies.
- `tools` is now a required injected service for the native media tools.

### Verification
- Full `npm test`: 863/863 pass.
- `dsh-plugin-preflight`: FAIL=0.

## [0.6.91] - 2026-10-20

### Security
- The OAuth callback trust-checks non-navigation requests; top-level provider redirects still work (#606).

### Packaging
- 0.6.90 was normalized by npm to 0.6.9 (trailing zero), so an exact 0.6.90 install does not exist and 0.6.9 sorts below 0.6.89. 0.6.91 supersedes both; do not use 0.6.90 or 0.6.9.

### Verification
- Full `npm test`: 850/850 pass.
- `dsh-plugin-preflight`: FAIL=0.

## [0.6.90] - 2026-10-20

> Packaging note: npm normalized this version to 0.6.9; it is superseded by 0.6.91.

### Security
- The OAuth callback now trust-checks non-navigation requests: top-level provider redirects still work, but cross-site fetch/subresource attempts are rejected with 403 (#606).

### Verification
- Full `npm test`: 850/850 pass.
- `dsh-plugin-preflight`: FAIL=0.

## [0.6.89] - 2026-10-20

### Client and Vendor Cleanup
- Settings navigation uses pluginNavigation.openBundle; the DOM scraper, label guessing and poll chains are removed (#624).
- Quota bars, LED/tag thresholds, clock padding and mm:ss formatting share one set of helpers (#626).
- The grok gRPC-web protobuf decoder and its optional credits fallback are removed; usage reads the billing JSON only (#630).
- Built-in provider ids, display names and isProvider now come from one registry shared by refs and vendors (#632).
- fetchWithTimeout returns the native Response; the res.json/res.text monkey-patching is removed and the request-wide AbortSignal enforces the body deadline (#633).

### Deferred (closed as not planned)
- #623 (split the 2040-line SubsSection) — architecture-only, needs an interactive UI harness.
- #627 (five PluginCard registrations) — distinct host slots/keys required for DSH 0.1/0.2 compatibility, not duplication.
- #629 (vendor factory for 12 OpenAI adapters) — needs per-vendor integration tests; deferred to a dedicated task.

### Verification
- Full `npm test`: 849/849 pass.
- `dsh-plugin-preflight`: FAIL=0.

## [0.6.88] - 2026-10-20

### Reliability and Cleanup
- VIP/tags/weight/isPro are persisted in Slot and returned by listAccounts (#591).
- Vendors return null instead of fabricated usage snapshots (#619).
- Vendors no longer mutate the caller's credential blob (#621).
- Outbound header values are sanitized for CRLF and non-Latin1 input (#622).
- Removed the unused sessions service from client inject (#628).
- Removed 43 dead translation keys, added missing lang/error/settingsError, and added a key-parity test (#635).
- Locale detection uses the lang key instead of translated prose (#614).
- The composer forecast uses the server analytics.forecast instead of a client EWMA (#625).
- Plugin-settings DOM polling is generation-guarded so a new navigation cancels old chains (#610).
- Alert, status and vault failures are surfaced instead of rendered as empty state (#612).

### Verification
- Full `npm test`: 847/847 pass.
- `dsh-plugin-preflight`: FAIL=0.

## [0.6.87] - 2026-10-20

### Breaking Changes
- The backup API exposes only `/dsh-subscriptions/vault/export` and `/vault/import`; the legacy `/export`, `/import`, `/export-backup` and `/import-backup` routes were removed (#599).

### Reliability and UI
- Config reload aborts stale requests and ignores out-of-order responses (#608).
- Client state timers are tracked and cleared on unmount (#609).
- Clipboard writes are awaited and caught (#611).
- Added the missing cancel/quota/subs5hWindow translations (#613).
- The proxy prefix ends with a slash, so /proxy-check keeps its own handler (#601).
- Custom vendor ids cannot collide with built-ins (#617); invalid profiles are skipped individually (#618).
- The updater reuses the shared request-trust policy (#634).
- Removed no-op vendor usage()/check fields (#631).

### Verification
- Full `npm test`: 836/836 pass.
- `dsh-plugin-preflight`: FAIL=0.

## [0.6.86] - 2026-10-20

> 0.6.85 was not published to npm because the registry kept a staged-version tombstone after the first publish attempt. 0.6.86 contains the same code and is the published artifact.

### Reliability and Security
- OAuth Connect opens its popup before the first await and keeps a fallback link; the slash command copies the URL when a popup is blocked (#595).
- ERNIE access_token is URL-encoded in the v1 chat URL (#636).
- Loopback parsing validates IPv4 octets; the updater uses the same rule (#603).
- /logout validates provider and index before clearing a credential ref (#607).
- /history relies on isTrustedSettingsRequest instead of re-checking Host (#602).
- SSE parsing caps the buffer at 8 MB and enforces a 10-minute deadline (#604).
- Claude billing fallback keys are sha256-based (#615).
- vendor-factory rethrows 401/403 from listModels (#616).
- Vendor error bodies are read with a 4 KB cap (#605).
- Copilot CLI removes its abort listener and escalates to SIGKILL (#620).

### Verification
- Full `npm test`: 826/826 pass.
- `dsh-plugin-preflight`: FAIL=0.

## [0.6.84] - 2026-10-20

### Security and Reliability
- Copilot CLI paths are restricted to copilot binaries (#573, breaking).
- Client links and images require http/https/dsh-app; data:image is allowed only for images (#586).
- Status vendor probes are bounded by a 15s vendorFetch timeout (#582).
- The diagnostic wizard uses canonical vendor signatures and a real proxy HEAD (#597).
- Vault exports use the package version; imports reject future majors (#598).

### Configuration and UI
- monthlyCost and per-account maxQueueSize are part of the Slot schema; monthlyCost is editable in the slot UI (#590, #592).
- Removed the dead INSTRUCTIONS branch (#593).
- The device polling effect has dependencies and handles errors (#594).
- Slot updates are functional and keyed by provider and index (#596).

### Breaking Changes
- `copilotCliPath` must point to a `copilot`, `github-copilot-cli` or `copilot-cli` binary; rename custom wrappers.

### Verification
- Full `npm test`: 813/813 pass.
- `dsh-plugin-preflight`: FAIL=0.

## [0.6.83] - 2026-10-20

### Security Hardening (Audit Batch 2)
- **OAuth and request trust**:
  - JetBrains and Perplexity require a real PKCE challenge and state (#576).
  - Antigravity requires an explicit client secret; the embedded default was removed (#577).
  - The headless redirect requires a trusted request and posts state only to a validated origin (#579).
  - Loopback settings requests pin Host to loopback or configured hosts (#572).
  - Sandboxed CLI discovery no longer reads the real Windows Credential Manager (#581).
- **Imports and settings**:
  - Imported credential blobs are validated before saving (#584).
  - Import and vault sync pass the settings revision they read (#585).
- **Vendors and proxy**:
  - Copilot CLI launches `.cmd` shims on Windows (#588).
  - Copilot stderr is capped and GitHub tokens are redacted (#589).
  - The proxy allowlist covers all built-in providers (#600).

### Breaking Changes
- Antigravity CLI imports must configure `antigravityClientSecret`; the embedded default no longer exists.

### Verification
- Full `npm test`: 802/802 pass.
- `dsh-plugin-preflight`: FAIL=0.

## [0.6.82] - 2026-10-20

### Security Hardening (Audit Fixes #568-#587)
- **OAuth and token transport**:
  - ERNIE token exchange sends client credentials in the request body instead of the URL (#568). The inference access token is tracked separately in #636.
  - Custom vendor config objects are no longer forwarded as HTTP headers (#569).
  - Settings `masterKey` now encrypts credentials at rest and matches `isEncryptedAtRest` (#570).
  - Custom vendor `authUrl`/`tokenUrl`/`baseUrl` require HTTPS; plain HTTP is allowed only for loopback hosts (#571).
- **Copilot CLI**:
  - Model ids are validated before argv construction, preventing flag injection (#574).
  - `stdin` EPIPE is handled without crashing the host (#583).
- **Grok**:
  - Bearer tokens are sent only to trusted xAI hosts (`api.x.ai`, `grok.com`/`*.grok.com`, loopback) (#575).
  - The CLI catalog cache is capped at 32 entries and keyed by `sha256(token)` (#587).
- **Diagnostics and OAuth state**:
  - Error buffer, diagnostics report and wizard redact Bearer tokens, API keys, JWTs and `key=value` credentials (#578).
  - Expired pending OAuth states are swept on start and every 60 seconds (#580).

### Breaking Changes
- Custom vendor endpoints using non-loopback `http://` must switch to `https://`.
- Grok `baseUrl` overrides must point to `api.x.ai`, `grok.com`/`*.grok.com`, or a loopback host.

### Verification
- Full `npm test`: 792/792 pass.
- `dsh-plugin-preflight`: FAIL=0.

## [0.6.81] - 2026-10-18

### Added & Enhanced (Issue #563 - Perplexity Pro & JetBrains AI Subscription OAuth Integration)
- **Perplexity Pro Subscription OAuth (Issue #563)**:
  - Integrated OAuth 2.0 PKCE authentication flow for Perplexity Pro accounts (`authorizeUrl`, `exchangeCode`, `refresh`).
  - Added discovery and catalog for official Perplexity models: `sonar-reasoning-pro` (with low/medium/high reasoning effort support), `sonar-pro`, `sonar-reasoning`, `sonar`, and `r1-1776`.
  - Added Pro plan decoration, profile avatar, and token usage endpoint integration.
  - Added token pricing rates in `lib/pricing.js` for value delivered calculations.
- **JetBrains AI Assistant Subscription Integration (Issue #563)**:
  - Direct OAuth PKCE authentication flow with JetBrains Accounts for AI Assistant subscribers.
  - Registered official JetBrains AI models: `jb-claude-3.5-sonnet`, `jb-claude-3.7-sonnet` (with reasoning efforts), `jb-gpt-4o`, `jb-o3-mini`, and `jb-deepseek-r1`.
  - Added user license check, license decoration, and `IntelliJ-IDEA` User-Agent forwarding.
- **Capability Matrix & Slot Lifecycle**:
  - Registered `perplexity` (200K context, low_med_high reasoning, tools) and `jetbrains` (200K context, budget reasoning, vision, tools) in `PROVIDER_CAPABILITIES`.
  - Added plan badges `[Pro]` and `[AI Assistant]` in WebUI slot cards.

## [0.6.80] - 2026-10-18

### Added & Enhanced (Issues #557 & #562 - Headless Auth Helper with SSH Port Forwarding & Automated Encrypted Vault Sync)
- **Headless Auth Helper with Auto-Generated SSH Port Forwarding & Terminal/Web QR Code (Issue #557)**:
  - Added SSH port forwarding command generator in `lib/headless-auth.js` (`generateSshTunnelCommand`) that computes the exact copyable command (`ssh -N -L <port>:127.0.0.1:<port> user@<host>`) using actual remote port and request origin host.
  - Implemented zero-dependency pure JavaScript QR Code generator (Byte Mode, ECC Level L, Versions 1-10) with terminal ANSI half-block rendering (`renderAsciiQr`) and inline SVG/Data URL rendering (`renderSvgQr`, `renderSvgDataUrl`).
  - Automatically emits ASCII QR code in terminal/journal logs on device authorization flows and renders high-contrast inline QR code in WebUI modal for mobile/camera scanning.
  - Added dedicated headless callback relay route `GET /dsh-subscriptions/oauth/headless-redirect` to complete OAuth exchanges and return postMessage/copyable code fallback.
  - Added WebUI 1-click "Copy SSH Command" button and expandable headless tips in Connect modal.
- **Automated Encrypted Vault Sync via WebDAV, S3, or Private Gist (Issue #562)**:
  - Supported automated remote encrypted backup and synchronization to WebDAV (Nextcloud, ownCloud, NAS), secret GitHub/Gitea Gists, and S3-compatible object storage (AWS S3, MinIO, Cloudflare R2) using native SigV4 signing.
  - Added `vaultSync*` configuration options in `Config` schema with automatic credential masking (`••••••`) and restoration in `publicConfig` and `restoreMaskedSecrets`.
  - Added background periodic synchronization loop in `lib/index.js` and optional automatic push after successful OAuth logins/refreshes (`vaultSyncAutoPush`).
  - Added management endpoints `POST /dsh-subscriptions/vault/sync/push`, `POST /dsh-subscriptions/vault/sync/pull`, and `GET /dsh-subscriptions/vault/sync/status`.
  - Added interactive "Automated Remote Vault Sync" controls and live status in the WebUI Vault modal.

## [0.6.79] - 2026-10-17

### Added & Enhanced (Issues #556, #558, #559, #561 - Capabilities Matrix, Billing Cycle Notifier, Pacing Runway & Value Delivered Counter)
- **Subscription Capability Matrix & Request Normalizer (Issue #556)**:
  - Introspected model & subscription tier capabilities: context window limits (128K, 200K, 500K Team, 1M, 2M Ultra), thinking modes, multimodal vision, and function tools.
  - Implemented adaptive request normalization in `lib/capabilities.js` and `streamWithRotation`: automatically clamps `maxTokens` and strips unsupported tools or reasoning parameters to prevent HTTP 400 Bad Request errors.
  - Rendered interactive capability badges on WebUI slot cards (`[500K Context] [Adaptive Thinking] [Vision] [Tools]`).
- **Billing Cycle Renewal Countdown & Payment Notifier (Issue #558)**:
  - Extracted billing cycle reset timestamps from token metadata and computed human-readable renewal countdown (`📅 Renews in X days (YYYY-MM-DD)` / `📅 Renews today`).
  - Added payment failure detector: identifies `past_due`, `unpaid`, and `payment_failed` statuses, rendering warning badge `⚠️ Payment Failed` / `⚠️ Renewal Overdue`.
  - Dispatches automated webhook alerts 48h/24h before expiry and immediately upon billing failures via `notifyBillingAlert`.
- **Quota Pacing Runway & Sliding Window Burn Predictor (Issue #559)**:
  - Real-time runway duration estimator (`calculatePacingRunway`) combining sliding window velocity and remaining quota percent.
  - Added color-coded pacing status indicators in WebUI: green `⏱️ Runway: Sustainable` / `> 2.5h`, yellow `⏱️ Runway: ~1h` (elevated), red `⏱️ Runway: < 15m` (critical).
  - Exposed runway metrics (`runwayMs`, `runwayText`, `pacingStatus`) in `/dsh-subscriptions/analytics` and slot view.
- **Subscription Value Delivered & API Cost Equivalent Counter (Issue #561)**:
  - Built official token pricing registry in `lib/pricing.js` for Claude 3.7 Sonnet, GPT-4o, o1, Grok, and Gemini models.
  - Computed monetary value delivered from prompt, completion, and cache tokens vs $20/mo flat subscription fee.
  - Rendered ROI widget in WebUI (`📊 $64.20 (3.2x ROI)`) and included value delivered metrics in telemetry and analytics.

## [0.6.78] - 2026-10-17

### Added & Enhanced (Issues #555 & #560 - Per-Slot Concurrency Queue & Atomic Refresh Mutex with Clock Drift Compensation)
- **Per-Slot Concurrency Queue & Stream Throttle Guard (Issue #555)**:
  - Added `maxConcurrency` configuration per slot in `Slot` schema, defaulting to 1 for consumer OAuth subscription safety.
  - Updated default `accountMaxConcurrency` from 2 to 1 in plugin config to protect against 429 rate limit triggers.
  - Preserved slot-level `maxConcurrency` during normalization, listing, and stream rotation.
  - Real-time stream tracking exposed on accounts view (`activeStreams`, `queuedStreams`, `maxConcurrency`).
  - Added interactive per-slot concurrency limit control (`⚡ 1`) and live badge (`⚡ N active · ⏳ M queued`) in WebUI slot cards.
- **Atomic Token Refresh Mutex Singleflight & Clock Drift Compensation (Issue #560)**:
  - Implemented singleflight mutex guarantee in `ensureFresh` deduplicating concurrent refresh calls for the same account into a single upstream request.
  - Dynamic server-to-vendor clock drift compensation: parses upstream HTTP `Date` header, tracks offset in ms, and adjusts local expiry calculations accordingly.
  - Expanded proactive refresh safety margin to 5 minutes (`300_000 ms`) with drift adjustment.
  - Integrated transient failure backoff to protect against tight retry loops and avoid slamming vendor OAuth token endpoints.

## [0.6.77] - 2026-10-16

### Added & Enhanced (Issue #550 - Encrypted Vault Backup/Restore & Credentials Encryption at Rest)
- **Encrypted OAuth Vault Backup & Restore**:
  - Export all active subscription account slots and OAuth credential blobs into an encrypted portable archive (`dsh-subscriptions-vault.enc`).
  - Strong AES-256-GCM encryption with user passphrase and PBKDF2/scrypt key derivation.
  - WebUI modal with 1-click file download and file upload input, allowing seamless migration across DSH instances.
- **Credentials Encryption at Rest**:
  - Optional encryption for local credential store on disk using master key (`DSH_SUBSCRIPTIONS_MASTER_KEY` environment variable or `config.masterKey`).
  - Automatically encrypts sensitive token fields at rest with AES-256-GCM and transparently decrypts upon access.
  - Exposes `isEncryptedAtRest` on accounts view and renders security status badge `🔒 Encrypted at Rest (AES-256-GCM)` in WebUI.
  - Masks `masterKey` in public configurations.

## [0.6.76] - 2026-10-16

### Added & Enhanced (Issue #549 - Rolling Quota Window Countdown & Multi-Tenant Organization Switcher)
- **Subscription Rolling Window Countdown Timer**:
  - Exact rate-limit reset boundary resolution across vendor headers (`Retry-After`, `x-ratelimit-reset`, Anthropic rolling 5-hour window, Codex 3-hour window).
  - Real-time countdown computation (`formatRollingCountdown`, `computeEffectiveResetAt`) displayed as `⏳ Window resets at HH:MM (in Xm · MM:SS)` with live ticking.
  - Rendered in slot card status header and exposed in `accountsView` (`resetAt`, `resetCountdown`, `resetWindowMs`).
- **Team & Enterprise Workspace / Organization Selector**:
  - Automatically extract and list organizations and workspaces from OAuth tokens and profile endpoints in `lib/jwt.js` (`organizationsFromToken`) and vendor profile hooks.
  - Multi-tenant organization switcher on account cards for ChatGPT Team/Enterprise, Claude Team/Enterprise workspaces, Google Antigravity project IDs, and Copilot enterprise organizations.
  - Dedicated endpoint `POST /dsh-subscriptions/accounts/switch-organization` dynamically switches active organization/workspace and immediately synchronizes live provider adapters.
  - Outgoing vendor requests include corresponding organization headers (`chatgpt-account-id`, `OpenAI-Organization`, `anthropic-organization-id`, `x-anthropic-organization`).

## [0.6.75] - 2026-10-16

### Added & Enhanced (Issue #548 - Proactive OAuth Health Probe & Zero-Downtime Invalidation Cascade)
- **Zero-Downtime Cascade on Mid-Flight Token Invalidation**:
  - Enhanced `isAuthError` in `lib/rotate.js` to identify HTTP 401, `TOKEN_REVOKED`, `invalid_grant`, and remote session terminations.
  - Transparent failover in `lib/stream-rotate.js`: when an account encounters mid-flight invalidation before output tokens are emitted, it marks the account in `SESSION_REVOKED` quarantine and immediately cascades to the next healthy account of the same vendor without breaking the chat session.
- **Proactive OAuth Refresh Token Health Probe**:
  - Hardened background probe loop in `lib/index.js` to proactively test refresh tokens via `store.ensureFresh` and `vendor.check`.
  - Automatically flags expired/revoked credentials with `store.recordBroken` and `SESSION_REVOKED` quarantine before user prompts fail mid-chat.
  - Dispatches webhook notifications via `notifySessionExpired`.
- **Prominent Status Warning Badge & 1-Click Re-Auth**:
  - Exposes `isRevoked` and `authWarning` in `lib/accounts.js:describeRef` and `lib/accounts-view.js`.
  - Renders red status badge `⛔ Revoked / Expired` and inline warning banner with direct 1-click `🔄 Re-authenticate now` button in WebUI.

## [0.6.74] - 2026-10-16

### Added & Enhanced (Issue #547 - Subscription Profile Identity, In-Place Re-Auth & OAuth Scope Health Inspector)
- **Subscription Profile Identity**:
  - Automatically extract and display authenticated user email, avatar/initials, and subscription plan tier (`Pro`, `Team`, `Max`, `Enterprise`, `Ultra`, etc.) on account cards.
  - Added JWT token claims decoders in `lib/jwt.js` (`decodeJwtPayload`, `chatgptAccountId`, `emailFromToken`, `planFromToken`, `avatarFromToken`, `scopesFromToken`).
  - Supported avatar rendering (fallback to initials circle) and email display in WebUI with full `privacyMask` protection (`pmE`).
- **In-Place 1-Click Re-Authentication**:
  - Dedicated re-authenticate actions for active slot refs (`REF_OAUTH_N`) that preserve existing slot metadata and credentials while refreshing OAuth authorization.
  - Completing re-auth clears any active cooldowns, quarantines, and cached refresh failure states (`store.clearRefreshFailure`, `store.clearCooldown`, `store.recordSuccess`).
  - Added direct inline `🔄 Re-authenticate now` button inside token refresh failure banners.
- **OAuth Scope Health Inspector**:
  - Added `lib/scope-inspector.js` validating granted token scopes against provider requirements (`REQUIRED_SCOPES` for Codex, Claude, Antigravity, Copilot, Grok).
  - Displays visible warning banner (`⚠️ OAuth scope warning`) with 1-click `🔄 Re-grant scopes` button when critical vendor permissions are missing.

## [0.6.73] - 2026-10-14

### Security & Hardening (Defense-in-Depth Audit #545)
- **OAuth Loopback Callback Path Boundary**:
  - Replaced prefix matching (`startsWith(path)`) in `lib/loopback.js` with boundary-aware path verification (`url.pathname === path || (path.endsWith("/") ? url.pathname.startsWith(path) : url.pathname.startsWith(path + "/"))`).
  - Off-path requests (e.g. `/auth/callback_evil`) now return HTTP 404 without consuming the one-shot OAuth slot or prematurely closing the loopback listener.
- **Desktop Scheme (`dsh-app:`) Hardening**:
  - Restricted allowed hosts for custom desktop protocol (`dsh-app:`) in `lib/http.js` to `app` and `localhost`.
  - Added strict remote socket verification: `dsh-app:` requests originating from non-loopback network sockets are immediately rejected (HTTP 403) before connection service delegation.
- **Plugin Updater Origin Verification**:
  - Hardened `isTrustedUpdateRequest` in `lib/updater.js` to check `Sec-Fetch-Site: cross-site` and validate `Origin` against `Host` before honoring the fast-path `x-dsh-plugin-update: 1` header on loopback.
- **Vendor Proxy Path Traversal Containment**:
  - Added backslash containment in `lib/routes/proxy.js` (`invalid path`, HTTP 400).
  - Verified and pinned vendor host containment in `subscriptions.request()` so vendor requests cannot escape declared vendor endpoints.

## [0.6.72] - 2026-10-13

### Added & Enhanced (Vendor Auth Doctor, Latency Ping, Model Sync & Client Modularization)
- **Vendor Auth Doctor (#543)**:
  - Added `lib/doctor.js` with comprehensive classification of authentication and network failures (`GEO_BLOCKED`, `TOKEN_EXPIRED`, `TOKEN_REVOKED`, `MISSING_SCOPE`, `QUOTA_EXHAUSTED`, `RATE_LIMIT`, `PROXY_ERROR`).
  - Integrated diagnosis verdicts and actionable recommendations into test connection responses and WebUI account cards.
- **Latency RTT Indicator & Fast Ping Probe (#542)**:
  - Real-time round-trip latency measurement to provider APIs with colored badges (`🟢 <250ms`, `🟡 <750ms`, `🔴 >750ms`).
  - Added dedicated `POST /dsh-subscriptions/ping` endpoint and wired latency grading into `/smoke` test responses.
- **Dynamic Model Catalog Discovery & Sync (#541)**:
  - Added `POST /dsh-subscriptions/accounts/sync-models` to query vendor live `/v1/models` catalogs.
  - Added interactive "🔄 Sync Models" button on account cards to discover new models dynamically.
- **Client Bundle Modularization & Store Limit Relief (#540)**:
  - Reduced `lib/client.js` bundle size from 217.3 KiB to < 199 KiB (>57 KiB buffer below 256 KiB DSH Store ceiling) via `h` alias, CSS minification, and dynamic instruction loading via `/dsh-subscriptions/instructions`.

## [0.6.71] - 2026-10-13

### Added & Enhanced (Smart Balancing, Accurate Reset Clock & Soft-Failure Sentinel)
- **Least-Loaded Smart Balancing (Idea 3 / #538)**:
  - Added configurable `rotationStrategy` in `lib/config-schema.js` (`round-robin`, `least-loaded`, `priority`).
  - In `least-loaded` mode, dynamically sorts accounts by highest remaining quota percentage / lowest utilization (`lib/rotate.js`), avoiding burning out individual accounts while others sit idle.
- **Accurate Quota Reset Clock Synchronization (Idea 8 / #538)**:
  - Added `lib/reset-clock.js` to parse exact reset timestamps from HTTP rate-limit headers (`Retry-After`, `x-ratelimit-reset`), error bodies, text messages, and vendor rolling windows (Claude 5h, Codex 3h, Grok 2h).
  - Wired into `lib/stream-rotate.js` to set cooldown and quarantine directly to exact reset boundary + safety buffer (+10s), preventing premature retries and unnecessary long outages.
- **Soft-Failure & Refusal Sentinel (Idea 9 / #538)**:
  - Added `lib/sentinel.js` to inspect initial stream output for capacity apologies and polite refusals under HTTP 200 before tokens reach client.
  - Intercepted soft-failures mark account in degraded cooldown (5m) and automatically cascade to the next healthy account or vendor.
- **WebUI Settings & Diagnostics Controls**:
  - Added Balancing Strategy dropdown and Soft-Failure Sentinel toggle in settings with English and Chinese localization.

## [0.6.70] - 2026-10-12

### Added & Enhanced (Resilience, Diagnostics & Fallback Enhancements)
- **Cross-Vendor Cascading Fallback & Configurable Provider Priority (#536)**:
  - Added configurable `cascadingFallbackOrder` in `lib/config-schema.js` and wired it into `resolveFallbackVendor` (`lib/cascade.js`) and `lib/adapter-manager.js`.
  - Added interactive provider priority reordering UI (▲/▼ buttons) in Settings WebUI.
- **1-Click Test Connection & Latency Measurement (#536)**:
  - Enhanced `/dsh-subscriptions/check` across all vendors to measure and return round-trip latency (`latencyMs`).
  - Added per-account `⚡ Test` button in settings table and modal pill with live status badges (`✓ 240ms` / `✗ Error`).
- **Live Cooldown Countdown & Availability Toasts (#536)**:
  - Rendered exact remaining countdown (`m:ss`) for accounts in cooldown.
  - Added in-app toast notification when an account recovers from cooldown and becomes available.
- **Proactive OAuth Token Heartbeat (#536)**:
  - Implemented `runProactiveHeartbeat` in `lib/index.js` to refresh expiring tokens ahead of time, preventing latency spikes on user queries.
  - Added `POST /dsh-subscriptions/heartbeat/run` manual trigger route and heartbeat telemetry in diagnostics report.
- **Recent Errors Ring Buffer & Inspector (#536)**:
  - Added `ErrorRingBuffer` (`lib/error-buffer.js`) holding the 20 most recent runtime stream and API errors with PII masking.
  - Added interactive Recent Errors Inspector in WebUI Diagnostics section with a Clear button.

## [0.6.69] - 2026-10-12

### Added & Enhanced (Antigravity Tiered Thinking Models, Tool Replay Sentinel & Stream Resilience)
- **Gemini 3 Tool-Call History Replay Sentinel (#534)**:
  - Injected `thoughtSignature: 'skip_thought_signature_validator'` on reconstructed `functionCall` blocks in `lib/messages.js`.
  - Fixes Gemini 3.x validation errors when replaying conversation history containing prior tool results in DSH's provider-neutral format.
- **Tiered Model Catalog & Dynamic Thinking Level Mapping (#534)**:
  - Preserved `gemini-3.8-flash-tiered` and `gemini-3.7-flash-tiered` in `fetchAvailableModels` (`lib/code-assist.js`) despite empty upstream display names.
  - Automatically expanded tiered models into High, Medium, and Low choices (`gemini-3.8-flash-high`, `gemini-3.8-flash-medium`, `gemini-3.8-flash-low`, etc.).
  - Added `antigravityTieredAlias` mapping in `lib/code-assist.js` and wired `streamOnce` in `lib/vendors/antigravity.js` to dispatch the upstream `*-flash-tiered` model ID while configuring `generationConfig.thinkingConfig: { thinkingLevel }`.
- **Stalled & Empty Stream Resilience with Auto-Retry (#534)**:
  - Added 30s idle stream timeout (`RESPONSE_TIMEOUT_MS`) in `lib/vendors/antigravity.js` and threaded `idleTimeoutMs` into `googleStream` in `lib/wire.js`.
  - Added `hasContent` tracking with `EMPTY_RESPONSE` error code when no content tokens are received.
  - Implemented automatic single retry on transient stream stalls before emitting chunks.
  - Added `TIMEOUT` and `EMPTY_RESPONSE` to `isSwitchableError` in `lib/rotate.js` for seamless multi-account pool rotation.
- **Documentation**:
  - Added `docs/antigravity-models-and-connectivity.md` network and model diagnostic guide.

## [0.6.68] - 2026-10-12

### Fixed & Enhanced (xAI Grok RFC 8628 Device Authorization Flow)
- **RFC 8628 Device Authorization Flow for xAI Grok (GH #17, #532)**:
  - Implemented `deviceStart` and `devicePoll` in `lib/vendors/grok.js` using xAI's RFC 8628 device endpoints (`https://auth.x.ai/oauth2/device/code` and `https://auth.x.ai/oauth2/token` with `urn:ietf:params:oauth:grant-type:device_code`).
  - Solves GitHub issue #17: xAI's CLI client ID (`b1a00492-073a-47ea-816f-4c329264a828`) returns a Grok Build user-code verification page without browser loopback redirection.
  - Enabled "Device Login" button for Grok slots in `lib/client.js` and wired "Connect" to launch the device flow directly, rendering the user code, direct verification link (`https://accounts.x.ai/oauth2/device`), and background polling.
  - Updated English and Chinese instructions in `lib/client.js`.

## [0.6.67] - 2026-10-11

### Fixed & Hardened (Claude Per-Account Billing Attribution Isolation)
- **Per-Account `cc_turn_index` & `cch` Isolation (#530)**:
  - Replaced process-wide `globalThis.__DSH_CC_TURN__` and `globalThis.__DSH_CC_H__` state in `lib/vendors/claude.js` with a bounded per-account state table (`billingAccountState` Map keyed by `accountId`, capped at 256 entries with FIFO eviction).
  - Pooled Claude subscriptions no longer share or mix `cch` session hashes or `cc_turn_index` counters across accounts; `lib/adapter.js` passes `accountId: account.id || account.ref` into `vendor.streamOnce()`.
- **Dynamic `cc_prompt_index` Calculation & Kill-Switch Documentation (#530)**:
  - `makeClaudeBillingHeader(cfg, context)` now computes `cc_prompt_index` dynamically from multi-turn conversation history (`Math.max(0, userTurns - 1)` in `options.messages`) or explicit `promptIndex` overrides (defaulting to `0` on single-turn prompts).
  - Documented kill-switch semantics (`CLAUDE_CODE_ATTRIBUTION_HEADER=0` environment variable and `cfg.disableBillingHeader === true`) in `docs/design/DESIGN.md`.

## [0.6.66] - 2026-10-11

### Added & Enhanced (Copilot CLI SDK Mode)
- **Native Copilot CLI SDK Mode & Local Tool Calling (#508)**:
  - Added native driver `lib/vendors/copilot-cli.js` supporting direct local execution via the `copilot` / `github-copilot-cli` binary.
  - Credential reading from local environments and config files (`~/.config/github-copilot/hosts.json`, `apps.json`, `~/.config/gh/hosts.yml`, `~/.copilot-cli/config.json`, env `GITHUB_COPILOT_TOKEN`, `GH_TOKEN`).
  - Automatic binary detection (`findCopilotCli`, `isCopilotCliAvailable`) searching configured paths, system `PATH`, and standard npm global/local directories (`~/.npm-global/bin`).
  - Streaming execution (`streamCopilotCli`) translating CLI process stdout into canonical DSH streaming events (`block-start`, `text-delta`, `tool-call-delta`, `finish`, `usage`).
  - Configuration options in `lib/config-schema.js`: `copilotMode` (`auto` [default], `cli`, `web`) and `copilotCliPath`.
  - Seamless fallback invariant in `lib/vendors/copilot.js`: in `auto` mode, prefers local CLI if available and falls back smoothly to direct web/OAuth API on error; in `cli` mode, strictly enforces CLI availability with structured error codes.
  - WebUI configuration dropdown and path input in `lib/client.js`.
  - Diagnostics integration in `lib/diagnostics.js` (`copilotCli: copilotCliInfo()`).

## [0.6.65] - 2026-10-11

### Added & Enhanced (Batch 4: Reasoning Effort Management & Contract Matrix)
- **Session-Scoped Reasoning Effort Management (#505)**:
  - Added pure reasoning engine `lib/reasoning-effort.js` with comprehensive vendor and model capability detection (`getModelReasoningCapabilities`), extraction (`extractReasoningOptions`), validation (`validateReasoningEffort`), session store with sliding TTL (`setSessionReasoning`, `getSessionReasoning`, `clearSessionReasoning`, `pruneSessionReasoning`, `getSessionReasoningStats`), and model-switch safety (`resolveEffectiveReasoning`).
  - Model switch safety invariant: when a session has stored reasoning effort (e.g. `high` for `o1`), but the user switches the conversation to a non-reasoning model (e.g. `gpt-4o`), `resolveEffectiveReasoning` automatically suppresses the effort to prevent upstream APIs from rejecting the request with HTTP 400.
  - Extended vendor coverage: Codex (`o1`, `o3`, `low/medium/high`), Claude (`claude-3-7-sonnet*`, `claude-4.6+`, adaptive thinking and token budget mapping), Antigravity/Gemini (`thinkingConfig` injection), Grok (`grok-3-mini`, `reasoning`), and Kimi (`k1.5`, `max` effort level).
  - HTTP endpoints `GET /dsh-subscriptions/session-reasoning`, `POST /dsh-subscriptions/session-reasoning`, `DELETE /dsh-subscriptions/session-reasoning` for session-scoped override.
  - WebUI reasoning controls in `lib/client.js`: session effort picker with model-aware badges and quick resets.
  - Telemetry integration in `lib/diagnostics.js` (`reasoning: getSessionReasoningStats()`).
- **Adapter Contract Matrix & Wire Protocol Guards (#521)**:
  - Added comprehensive provider × capability matrix test suite `test/contract-matrix.test.mjs` verifying 8 providers (`codex`, `claude`, `antigravity`, `grok`, `copilot`, `cursor`, `kimi`, `ollama`) across 7 protocol capabilities (`stream`, `tools`, `reasoning`, `usage`, `caching`, `auth_errors`, `rate_limit`).
  - Strict contract enforcement: offline deterministic wire verification ensuring protocol changes or vendor API deviations are immediately flagged before reaching production.
  - Malformed vendor response guards: verifying corrupted SSE chunks and vendor error payloads translate cleanly into structured terminal error events without crashes or unhandled rejections.

## [0.6.64] - 2026-10-09

### Fixed (Critical Hotfix: Desktop Referer Loopback Guard)
- **DSH Desktop Electron HTTP Forwarding Compatibility (#524)**:
  - Fixed `isTrustedSettingsRequest` in `lib/http.js` where requests from DSH Desktop (Electron) carrying `Referer: dsh-app://app/` failed the `referer.host === host` equality check prior to loopback and connection service verification, causing all settings routes (`/config`, `/accounts`, `/oauth`, `/proxy`, `/diagnostic-wizard`) to reject with HTTP 403 Forbidden.
  - Restricted strict `host` equality check to standard web schemes (`http:`, `https:`), allowing application schemes (`dsh-app://`) to proceed cleanly to loopback and connection service checks.
  - Preserved fail-closed cross-site / CSRF protection for web-profile requests while restoring full functionality on DSH Desktop.

## [0.6.63] - 2026-10-09

### Added & Enhanced (Batch 3: Diagnostic Wizard & Cache-Aware Session Pin)
- **Guided Diagnostic Wizard (#519)**:
  - Added pure diagnostic analysis engine `lib/diagnostic-wizard.js` with structured step-by-step verification: credentials and expiry status, proxy and gateway configuration, token freshness and singleflight OAuth refresh, and model catalog reachability without incurring paid inference.
  - Standardized step states (`pass`, `fail`, `warn`, `skipped`) and error codes (`MISSING_CREDENTIAL`, `EXPIRED_ACCESS_TOKEN`, `TOKEN_EXPIRED_NO_REFRESH`, `VALIDATION_REQUIRED`, `PROXY_UNREACHABLE`, `TOKEN_REVOKED`, `CATALOG_OK`).
  - Automatic data redaction via `sanitizeDiagnosticData`: masks tokens, bearer headers, passwords, keys, and private emails across the entire report and export payloads.
  - Added HTTP endpoint `POST /dsh-subscriptions/diagnostic-wizard` and interactive WebUI modal wizard with actionable troubleshooting advice and one-click masked report copying.
- **Cache-Aware Session Pinning (#520)**:
  - Upgraded session affinity engine in `lib/session-pin.js` with prompt caching awareness (`isCacheAwareProvider`, `CACHE_AWARE_PROVIDERS` for Claude, Codex, Antigravity, and Grok).
  - Sliding TTL on active turns (`touchSessionPin`), tracking pinned hits and saved cache read tokens (`recordSessionCacheUsage`).
  - Strict priority invariant in `lib/rotate.js`: account cooldown, quarantine, zero quota, and model incompatibility automatically release the pin with documented reason codes (`pinned_cooldown`, `pinned_quarantine`, `pinned_zero_quota`, `pinned_exhausted`, `pinned_model_mismatch`) before cascading to healthy accounts.
  - Decision tracing captures `cache_pinned` versus `session_pinned` and displays dedicated visual affinity badge in WebUI telemetry traces.
  - Integrated pin telemetry in `lib/diagnostics.js` (`pins: getSessionPinStats()`).

## [0.6.62] - 2026-10-09

### Added & Enhanced (Batch 2: Analytics & Concurrency Queue)
- **Subscription & Cache Analytics (#511)**:
  - Added pure analytical engine `lib/analytics.js` with comprehensive caching, latency, and throughput metrics (`calculateCacheMetrics`, `calculatePerformanceMetrics`, `calculateHourlyBuckets`, `calculateAccountBreakdown`, `calculateQuotaForecast`, `calculateAnalytics`).
  - Real-time token efficiency: cache hit rate %, prompt/completion/cached token ratios, TTFT (avg, p95, min, max), and generation speed (tokens/sec).
  - 24-hour activity distribution histogram: hourly request density, cached tokens, and error distribution.
  - Quota runway & depletion forecasting: burn rate per account, projected hours until exhaustion, and pre-reset depletion warnings.
  - HTTP endpoints `GET /dsh-subscriptions/analytics` and enriched diagnostic reports.
  - Interactive telemetry card in WebUI: cache performance overview, pure CSS 24-hour activity histogram, and quota exhaustion alert banners.
- **Request Concurrency Queue & Overload Protection (#518)**:
  - Added bounded concurrency queue engine `lib/concurrency-queue.js` (`ConcurrencyQueue`, `defaultConcurrencyQueue`) with per-key concurrency limits, bounded queue depth, timeout eviction, and zero-leak slot lifecycle.
  - Integrated with streaming rotation (`streamWithRotation` in `lib/stream-rotate.js`): acquires queue slot before streaming attempt, guarantees release on completion, error, or mid-stream disconnect.
  - Cooperative cancellation via `AbortSignal`: queued requests evict immediately on client cancel without slot leaks or lingering timeouts.
  - Automatic load shedding & pool failover: queue overflow (`QUEUE_OVERFLOW`, HTTP 429) and timeout (`QUEUE_TIMEOUT`, HTTP 504) dynamically cascade to next available account in the pool before rejecting.
  - Configuration settings: `enableQueue` (default true), `accountMaxConcurrency` (default 2), `maxQueueSize` (default 20), `queueTimeoutMs` (default 30000).
  - Live queue telemetry in WebUI and HTTP endpoint `GET /dsh-subscriptions/queue`.

## [0.6.61] - 2026-10-09

### Added & Enhanced (Batch 1: Decision Traces & Dynamic Model Catalog)
- **Rotation Decision Tracing & Routing Explanation (#517)**:
  - Added synchronous decision tracing in account selection, rotation, streaming retry, cascade fallback, and session pinning (`pickAccountWithTrace`, `_decisionTrace`, `onDecisionTrace`).
  - Standardized reason codes: `session_pinned`, `healthy_tier0`, `healthy_tier1`, `tier2_fallback`, `quarantine`, `cooldown`, `zero_quota`, `hard_exhausted`, `soft_exhausted`, `vip_reserved`, `tag_mismatch`, and `no_usable_account`.
  - Zero post-hoc reconstruction: traces capture exact account state, metrics, and failure reasons at the moment decisions occur without state drift.
  - Exposed decision history in `HistoryStore`, `GET /dsh-subscriptions/history`, `GET /dsh-subscriptions/diagnostics`, and WebUI telemetry card («🧭 Rotation & Routing Decisions»).
- **Enriched Dynamic Model Catalog with Pool Health, Quotas & Capabilities (#507)**:
  - Added `lib/models-catalog.js` with comprehensive capability inference (`vision`, `tools`, `reasoning`, `coding`, `fast`) and context window definitions.
  - Pool-level health calculation: individual account quarantine degrades rather than disables the pool when healthy alternative accounts exist (`healthy`, `degraded`, `cooldown`, `quarantined`, `exhausted`, `unavailable`).
  - Real-time pool quota percentage and live reset countdown badges.
  - Added HTTP endpoint `GET /dsh-subscriptions/models` and enriched `configResponse` model catalog.
  - Replaced static chip grid in plugin settings with reactive model catalog including capability tags, context window badges, and status indicators.

## [0.6.60] - 2026-10-07

### Fixed & Enhanced
- **Antigravity Client Secret Configuration Schema (#515, GH #16)**:
  - Added `antigravityClientSecret: z.string().role("secret").default("")` to `Config` schema in `lib/config-schema.js`, allowing users to enter custom Google OAuth client secrets without schemastery dropping them.
  - Fully integrated with `publicConfig` redaction (`••••••`) and `restoreMaskedSecrets` preservation.
- **Resilient CLI Token Refresh & Default Public Client Credentials (#515, GH #16)**:
  - Added default public application credentials for the standard Gemini / Antigravity CLI client (`Google Gemini CLI Client ID` / `Google Gemini CLI Client Secret`) in `lib/vendors/antigravity.js` and `lib/import-auth.js`.
  - Imported CLI sessions now refresh tokens smoothly without expiring after 1 hour or requiring manual secret input.
  - Hardened error handling in `antigravity.js::refresh()`: replaces raw HTTP 400 errors with actionable guidance to configure `antigravityClientSecret` when client secret is required by a custom OAuth client.
- **Windows Credential Manager CLI Discovery (#515, GH #16)**:
  - Added Windows Credential Manager target `gemini:antigravity` inspection on `win32` platform in `lib/import-auth.js`, enabling `📥 From CLI` to discover active CLI sessions directly when `agy` stores credentials in Windows Credential Manager.

## [0.6.59] - 2026-10-06

### Added & Enhanced (Sprint 1: Quarantine Control, Quota Countdown & In-App Alerts)
- **Manual Quarantine Control & Instant Warmup Probe (#509)**:
  - Added HTTP endpoints `POST /dsh-subscriptions/quarantine/park` and `POST /dsh-subscriptions/quarantine/probe`.
  - Added UI actions in account slot cards: `⏸ Park` (manually quarantine an active account for 1 hour for maintenance/debugging), `🔄 Probe Now` (trigger immediate warmup micro-probe via `probeWarmup` with `force=true`), and `✕ Release` (immediately clear quarantine state).
  - Added canonical reason `REASON_MANUAL_PARK` in `lib/quarantine.js`.
- **Live Quota Reset Countdown Timers (#506)**:
  - Added real-time per-second countdown timer `ResetCountdown` in `SubsPill` and account cards in settings.
  - Automatically calculates remaining time until rolling quota reset window (`account.quota.resetAt`, `five_hour`, `seven_day`, `primary_window`) using canonical `formatRelativeReset`.
- **In-App Toast Alerts & Webhook Notifications (#510)**:
  - Added lightweight non-intrusive floating toast alerts (`.dsub-toast-container` / `.dsub-toast`) in DSH chat interface, styled with canonical `--dsw-alias-state-*` tokens.
  - Added `notifyQuarantineEntered` and `notifyQuarantineReleased` helpers in `lib/alerts.js` with automatic translation to in-app toasts and optional external webhook alerts.
  - Added `enableToasts: z.boolean().default(true)` in configuration schema to allow toggling popup notifications.

## [0.6.58] - 2026-10-06

### Fixed
- **Theme Contract & Canonical CSS Tokens (#501, #504)**:
  - Replaced legacy CSS custom properties with canonical `--dsw-alias-*` tokens across `lib/client.js`.
  - Added automated theme contract guard `test/theme-contract.test.mjs` ensuring zero unmapped or hardcoded color tokens in frontend styles.

## [0.6.57] - 2026-10-06

### Fixed
- **Claude OAuth Protocol & Billing Header (#498, #499, #500, GH #14, GH #15)**:
  - Use `Bearer` authentication for Claude OAuth models and inject required billing headers.
  - Isolate `extra_usage` metadata parsing to prevent unexpected upstream protocol divergences.

## [0.6.56] - 2026-10-05

### Fixed & Hardened
- **Vendor Configuration Schema & Adapter Security (#489, #493, #494, #497)**:
  - Explicitly declare vendor settings in schema with strict input validation.
  - Harden custom vendor URLs against SSRF and guard internal adapter host API.

## [0.6.55] - 2026-10-05

### Security
- **Security Hardening & Token Protection (#487, #488, #490, #491, #492)**:
  - Resolve path traversal vectors in static and export handlers.
  - Implement constant-time comparison for token and secret verification.
  - Guard OAuth redirect trusts against header poisoning.

## [0.6.54] - 2026-10-04

### Added
- **Smart Quota Drainer Balancing Strategy (#485, #486)**:
  - Implement `drainBeforeReset` strategy to prioritize accounts nearing rolling quota reset windows.
  - Configurable `drainSafetyPercent` threshold to avoid sudden 429 exhaustion before window resets.

## [0.6.53] - 2026-10-03

### Fixed
- **Zero-Cyrillic Contract in Frontend Client (#318, #483)**:
  - Eliminate Cyrillic string literals from navigation helpers in `lib/client.js`.
  - Pass automated contract guard `test/contract-guards.test.mjs` with 0 Cyrillic characters in `lib/*.js`.

## [0.6.52] - 2026-10-03

### Fixed & Hardened
- **Quarantine Warmup Contract & Pacing Isolation (#350, #352, #459, #481)**:
  - Canonical 3-argument signature for `vendor.check(blob, cfg, fetchImpl)`.
  - Isolate quota reset windows in auto-pacing sample calculations.
  - Multilingual navigation resilience in DSH 0.2 Settings dialog.

## [0.6.51] - 2026-10-02

### Fixed
- **Antigravity CLI Expiry Normalization (GH #13, #478)**: Normalize ISO 8601 string expiry (including nanoseconds and timezone offsets), epoch seconds, and epoch milliseconds into numeric Unix milliseconds in `lib/blob.js`, preventing `Number(ISODateString) === NaN -> 0` and eliminating premature immediate refresh cycles.
- **Antigravity OAuth Client ID Extraction & Retention (GH #13, #478)**: Safely extract Google OAuth Client ID from `id_token` JWT `aud`/`azp` metadata when direct fields are absent; preserve `clientId`, `clientSecret`, and `idToken` across serialization cycles in `lib/blob.js`.
- **Antigravity Refresh Guard (GH #13, #478)**: In `lib/vendors/antigravity.js::refresh()`, prioritize `cfg.clientId` over `blob.clientId`, guard against missing client ID with an early descriptive error to prevent Google OAuth HTTP 400 (`invalid_request: Could not determine client ID from request`), and retain client metadata across token refreshes.
- **CLI Discovery (#478)**: Detect local credentials from `~/.gemini/oauth_creds.json` in addition to CLI proxy paths.

## [0.6.50] - 2026-10-02

### Fixed & Hardened (Round 3 Audit Resolution)
- **HTTP / Routes (#374)**: Strict fail-closed authentication on sensitive routes (`/config`, `/status`), reject unauthenticated remote requests with matching host, exact cookie token lookup, and safe Cordis context connection access.
- **Accounts / Credentials (#442)**: Prevent credential resurrection after logout when in-flight `saveBlob` resolves, unconditionally executing `credentials.unset`.
- **Rotation / Quarantine (#350)**: Expired quarantine accounts require active warmup micro-probe (`vendor.check`) before returning to the active rotation pool, with exponential backoff on probe failure.
- **Quota / Forecast (#352)**: Record sliding-window `quotaSamples` from actual quota snapshots, calculate `pacePerHour` via `calculateBurnRatePerHour`, and populate backend pacing inputs for `computePacingRisk`.
- **UI / Client (#459)**: Resilient "All Settings" navigation in SubsPill to DSH 0.2 Plugins package card via native capability and standard `PLUGIN_LABELS` / `data-plugin-package` title button triggers.
- **Documentation (#434)**: Synchronize `docs/design/DESIGN.md` active version to 0.6.50, update slot architecture (`plugins.bundle.config`, `plugins.row.config`, `conversation.session.header.actions`).
- **Distribution (#326)**: Release v0.6.50 to npm public registry and migrate production runtime from file tgz dependency.

## [0.6.49] - 2026-10-02

### Fixed & Enhanced
- Codex: normalize tool `call_id` to <= 64 chars to prevent OpenAI HTTP 400 errors (Refs: GH #12, #474)
- Codex: add `gpt-6.1-sol` model and bump default `clientVersion` to `0.160.0` (Refs: GH #11, #473)
- Tools: preserve boolean schema contracts (`normalizeJsonSchema(false) === false`) (Refs: #403)
- Accounts: prevent credential mutation races and false unsetting on concurrent refresh/write (Refs: #442)
- Adapter: record and persist quarantine on native HTTP 429 and clear on success (Refs: #350)
- Adapter Manager: propagate `autoPacing` configuration into `streamWithRotation` (Refs: #352)
- HTTP / Routes: fail-closed authentication on sensitive routes, reject forged headers/cookies on non-loopback (Refs: #374)
- Status / Settings: enforce host revision CAS and return HTTP 409 on version conflict (Refs: #379)
- Wire / Adapter: capture `reasoningTokens` in streaming chunks and forward to history (Refs: #449)
- UI / Client: fix "All Settings" navigation on DSH 0.2 via Plugins panel (Refs: #459)

## [0.6.43] - 2026-10-01

### Fixed
- Eliminate empty catch block in redirect headers sanitizer (Refs: #322)

## [0.6.42] - 2026-10-01

### Fixed & Enhanced (Block 6 - Developer Tooling, Timeout Tuning, CLI Import & Typechecking)
- Support environment-only Cursor and Kiro imports and canonical Claude alias (Refs: #452)
- Apply network timeouts to all external calls with body protection and error classification (Refs: #322)
- Declare local ESLint and update dev core dependencies for clean reproducibility (Refs: #457)
- Add JSDoc typing for core modules and ensure typecheck passes cleanly with zero errors (Refs: #304)

## [0.6.41] - 2026-10-01

### Fixed & Enhanced (Block 5 - UI, Settings Card, Runaway Guard, Telemetry & Quota)
- Publish custom vendor catalog with actual profile id instead of 'custom' (Refs: #451)
- Remove synthetic fake quota percentages from 8 vendor modules (Refs: #454)
- Deduplicate concurrent usage refreshes with single-flight locking (Refs: #455)
- Ensure stream finalization and history recording run under runaway guard via exactly-once finally lifecycle (Refs: #456)
- Surface cache efficiency and token savings in UI telemetry and analyze-session event mapping (Refs: #386)
- Restore settings card accessibility and fix All Settings navigation on DSH 0.2 (Refs: #459)

## [0.6.40] - 2026-10-01

### Fixed & Hardened (Block 4 - Stream, SSE, Responses & Wire Hardening)
- Preserve valid JSON Schema combinators (anyOf, oneOf, allOf) and keywords in tool normalizer (Refs: #403)
- Preserve remote HTTP image URLs in Anthropic and Gemini payloads (Refs: #404)
- Preserve query parameters in HTTP proxy routes (Refs: #446)
- Fix loggedInProviders array indexing in subscriptionImages service (Refs: #447)
- Align stream finish reasons with canonical DSH LLM contract (Refs: #448)
- Preserve input and cache token usage across stream adapters (Refs: #449)
- Handle DONE signal cleanly and prevent abrupt EOF false success (Refs: #450)

## [0.6.39] - 2026-10-01

### Fixed & Added (Block 3 - Account Pool, Health & Rotation Resilience)
- Fix healthScore=0 fallback evaluation during account sorting (Refs: #342)
- Expand cross-vendor fallback chains and guard signal abortion (Refs: #349)
- Persist quarantine state and add warmup helpers (Refs: #350)
- Integrate autoPacing load balancing strategy (Refs: #352)
- Prevent race condition during adapter disposal (Refs: #363)
- Expose account counters and health callbacks (Refs: #443)
- Provide pickAccount locked pool fallback (Refs: #444)

# Changelog

## [0.6.38] - 2026-10-01
### Storage, Vault Resilience & Dynamic Model Discovery
- Dynamic listModels caching and live catalog endpoints for Copilot, Claude, Grok, and Codex (Refs: #458)
- Preserve masked secrets on GET-config partial updates (Refs: #242)
- Preserve proxyUrl, expiresAt, and custom parameters during slot normalization (Refs: #343)
- Enforce strict CAS revision validation on config updates (Refs: #379)
- Enforce settings update failure rollback and safe ref cleanup (Refs: #439)
- Preserve custom blob properties in serializeBlob and parseBlob (Refs: #440)
- Isolate static API key imports from OAuth token refresh routines (Refs: #441)
- Enhance credential save and delete error handling and ref validation (Refs: #442)

## [0.6.37] - 2026-10-01
### Security & Hardening
- Enforce same-origin auth check on sensitive GET routes (Refs: #374)
- Resolve redirectFor signature compatibility across OAuth routes (Refs: #437)
- Enforce strict state validation on OAuth complete endpoint (Refs: #438)
- Sanitize bearer headers and cookies on external/cross-origin requests (Refs: #445)
- Restrict credential ref targets in legacy import handlers (Refs: #360)
- Enforce KDF and minimum passphrase length in legacy export routines (Refs: #414)
- Sanitize Copilot CLI token import duration and initial expiration (Refs: #453)

## 0.6.36

### Fixes & Hardening
- **Settings Dynamic Sync (#430)**: ensured `onSettingsChanged` and `ctx.inject(['settings'])` properly trigger `syncSnapshot()` on host configuration changes, keeping custom vendors, adapter registries, and Ollama fallback synchronized in runtime.
- **Volatile Schema Resilience & Dev Dependency (#431)**: introduced defensive runtime fallback for `.volatile()` in `lib/config-schema.js` and added `@deepseek-ai/schemastery: "^3.18.4"` to `devDependencies` to restore test runner stability across all environments.
- **Retired Slot Cleanup (#427)**: removed legacy `settings.plugin.item` registration from `lib/client.js` in favor of primary DSH 0.2 slots `plugins.item` and `plugins.row.config`.
- **Vendor & Core Encapsulation (#432, #433)**: encapsulated `DEVICE_AUTH_URL` in `lib/vendors/codex.js` and internal helpers (`scrubReport`, `decodeJwtPayload`, `reconcileResponsesInput`, `applyClaudeThinking`, `enrichAntigravityAccount`).
- **Design Contract Alignment (#434)**: updated active version to `0.6.36` and documented current UI slot surfaces in `docs/design/DESIGN.md`.

## 0.6.34

### Fixed
- **Peer gate on DSH 0.2.0-rc.1** (#58): DSH skips a profile bundle whose `peerDependencies` exclude the running version, so this plugin was absent from the profile with no error in the UI. Every `@deepseek-ai/dsh-*` peer now names both the 0.1.7-rc.2 and 0.2.0-rc.1 lines, because semver does not admit a prerelease of the next minor into a range that does not name it.

Notable changes to `@goodandready/dsh-subscriptions`.

## 0.6.33

### Fixes & Hardening
- **Cordis Logger Guard (#421)**: eliminated un-injected `ctx.log` reference in plugin entry point `lib/index.js` to strictly adhere to Cordis proxy invariants.
- **Preflight Error Handling (#422)**: documented rationale for empty catch blocks in updater routines (`lib/updater.js`).
- **Vendor Encapsulation (#423)**: encapsulated internal provider constants across `lib/vendors/*.js` to protect module boundaries.
- **Design Contract Fix (#424)**: resolved duplicate word typo in `docs/design/DESIGN.md`.

## 0.6.32

### Fixes
- **Cordis History Directory Invariant (#419)**: removed un-injected `ctx.historyDir` access in plugin entry point `lib/index.js` which triggered Cordis Context proxy trap on host startup; added regression guard testing `apply()` against strict Cordis context proxy.

## 0.6.31

### DevOps & Resilience
- **Repository Hygiene & Worktree Pruning (#415)**: pruned merged and obsolete branches, removed stale `/tmp/pub-subs` worktree, and brought root checkout into sync with `origin/main`.
- **Updater Lockfile Resilience & Supply-Chain Protection (#416)**: dropped `--config.minimumReleaseAge=0` override to preserve pnpm release-age protection; introduced PID-aware `package.json.lock` validation returning HTTP 409 Busy on concurrent installations and ensuring stale locks from terminated children are automatically cleaned up on timeout.

## 0.6.30

### Fixes & Security
- **Test History Isolation Guard (#411)**: isolated test history storage directory (`resolveHistoryDir`) via `DSH_HISTORY_DIR`/`DSH_STORAGE_DIR`/`DSH_HOME` and added test setup guard ensuring production `~/.dsh` is never touched by unit test runs.
- **Hermes Mentions Removal (#412)**: removed legacy references to Hermes agent from UI instructions, client placeholder hints, and CLI credential importer.
- **Local Discovery Coding-Agent Configs Cleanup (#413)**: removed unsupported coding-agent configurations from local credential discovery to avoid importing incomplete or unroutable profiles.
- **Vault Passphrase & Key Derivation Hardening (#414)**: enforced a minimum 12-character passphrase on vault token export with scrypt `N=131072` (DSHE3) and PBKDF2 600,000 iterations (DSHE2) while preserving backwards-compatible decryption for existing backups.

## 0.6.29

### Fixes & Hardening
- **Theme Variables in CSS (#406)**: replaced hardcoded hex fallback `#3b82f6` in `.dsub-speed-tag` styles with pure theme variable `var(--dsw-alias-brand-default)`.
- **Runtime Quota Alerts & Session Expiration Wiring (#407)**: wired `checkQuotaThresholds` into adapter quota capture and `notifySessionExpired` into `streamWithRotation` on 401/`TOKEN_REVOKED` errors; dynamically resolved User-Agent from `package.json` in external webhook dispatcher.
- **Snapshot Status in Settings PluginCard (#408)**: added handling of host configuration status in `PluginCard` (`props.status === loading` and `props.status === unavailable`) to comply with DSH slot contracts.
- **Canonical Plugin Updater Aliases & Fail-Closed Validation (#409)**: registered canonical route aliases `/api/@goodandready/dsh-subscriptions/update` and `/api/dsh-subscriptions/update`; enforced strict fail-closed origin validation using `isTrustedSettingsRequest`.

## 0.6.28

### Features & Optimization
- **Prompt Caching Prefix Stabilization & Ephemeral Controls (#400)**: normalized whitespace and CRLF line endings in system prompts and instructions; attached Anthropic ephemeral `cache_control` breakpoints to system text block, the last tool definition, and the second-to-last user conversation turn in multi-turn dialogues to achieve 90%+ cache hit rate and instant TTFT.
- **Stream Runaway Circuit-Breaker Guard (#401)**: added `RunawayDetector` and `withRunawayGuard` in `lib/runaway-guard.js` to monitor live generation streams, automatically terminating with a clean `stop` finish chunk when consecutive repetitive tokens (>=30) or cyclic n-gram loops (>=6 repetitions) are detected, saving user quota and preventing UI lockups.
- **Universal Tool Schema Normalizer (#403)**: implemented `normalizeTools` and `normalizeJsonSchema` in `lib/tools-normalizer.js`, stripping unsupported meta properties (`$schema`, `$id`), sanitizing function names (`^[a-zA-Z0-9_-]{1,64}), validating top-level object parameters, and pruning enum lists across OpenAI, Anthropic, Gemini, and Codex.
- **Universal Multimodal Payload Normalizer (#404)**: added `extractImages` and vendor format converters in `lib/images.js` (`toOpenAiImage`, `toAnthropicImage`, `toGeminiImage`, `toCodexImage`), extracting and cross-converting data URIs, base64 payloads, and image URLs seamlessly for all vision models.

## 0.6.27

### Features & WebUI
- **Live Quota Reset Countdown Timers (#394)**: added live relative countdown timers in account cards and header status chip (`formatRelativeReset`), parsing ISO timestamps and epoch formats from upstream quota windows to show exact time remaining until quota replenishment.
- **TTFT & Token Generation Speed Telemetry (#395)**: tracked time-to-first-token (TTFT) and generation speed (tokens/sec) during streaming requests in adapter; aggregated metrics per slot in `HistoryStore` and surfaced live speed badges (`⚡ TTFT: 340ms · 45.2 t/s`) on account cards.
- **Encrypted Profile Backup with PBKDF2 (#396)**: added export and import backup functionality using PBKDF2 (100k iterations, SHA-256) and AES-256-GCM (`DSHE2:`), maintaining backward compatibility with `DSHE1:` (scrypt); added user-friendly Export and Import modals in settings with direct file download (`.enc`) and clipboard copy.

### Providers & OAuth
- **GitHub Copilot Device Code Flow (#398)**: integrated official GitHub Copilot subscription provider via headless Device Code OAuth (`https://github.com/login/device`), automatic token capture and polling, model catalog (`claude-3.7-sonnet`, `gpt-4o`, `o1`, `o3-mini`), and local CLI session importer.

## 0.6.26

### Bug Fixes & Wire Protocol
- **Tool-Call ID & Index Guarantees (#390, GH #8)**: ensured `googleStream()` assigns a dedicated block index and non-empty string `id` (`gemini_call_<n>` or upstream id) to every `tool-call-delta` chunk, resolving `TypeError: tool-call-delta id must be a string` in DSH stream validator. In `anthropicStream()`, mapped and preserved `tool_use` block `id` across all `input_json_delta` chunks. Coerced token counters with `?? 0` across stream usage chunks to ensure lossless JSON serialization.
- **Gemini Tool Schema Enum Sanitization (#392, GH #10)**: trimmed, filtered empty/whitespace-only strings, and deduplicated `schema.enum` in `toGeminiSchema()`; omitted the `enum` property entirely if empty to prevent Google `400 INVALID_ARGUMENT` crashes.
- **Antigravity Quota Windows Resolution (#389, GH #7)**: prevented pure-numeric array indices (`/^\d+$/`) from becoming window names in `usageWindows()`; resolved semantic identifiers (`modelId`, `model`, `window`, `name`, `id`, `scope`). For model buckets, only 1-2 active models with `usedPercent > 0` are surfaced, returning `null` when all are at 0% to prevent cluttering the UI. Standard named windows (`5h`/`7d`) preserved.
- **Transient Google Region Error Recovery (#391, GH #9)**: added `isRegionError()` classifying HTTP 400 `FAILED_PRECONDITION` / `"User location is not supported"` as switchable in `isSwitchableError()`. Added in-place retry (up to 2 attempts with 400ms backoff) in `streamWithRotation()` before rotating account slots.

## 0.6.25

### Security & Hardening
- **Route Authorization Guard (#385)**: enforced `isTrustedSettingsRequest(req)` on `POST /dsh-subscriptions/analyze-session`, returning `403 Forbidden` on cross-site/unauthenticated requests.

### Features & WebUI
- **Session Cache Analyzer Integration (#386)**: connected the session cache analyzer to Settings WebUI diagnostics block with an on-demand analysis action (`runAnalyzeSession`) and display of weighted cache hit percentage and saved tokens, localized for `en` and `zh`.

### Technical Debt & Quality
- **Test Suite Lint Cleanliness (#387)**: fixed all 25 ESLint errors across the `test/` suite and updated `npm test` to validate both `lib/` and `test/` directories (`eslint lib/ test/`).

## 0.6.24

### Features & Models Catalog
- **Codex GPT-6 Catalog Gating (#383, #384)**: bumped default Codex `clientVersion` from `0.147.0` to `0.157.1` in `lib/vendors/codex.js`, unlocking the complete GPT-6 and modern GPT-5.x model family (`gpt-6-astra`, `gpt-6-sol`, `gpt-6-luna`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`, `gpt-5.5`).
- **Configurable Codex Client Version**: added `codexClientVersion` property to the `Config` schema in `lib/config-schema.js` with documentation, enabling custom client version override without code modifications.
- **Modern Fallback Models**: refreshed default Codex catalog fallback list to modern GPT-6 and GPT-5.x generation models when the live `/models` endpoint is unreachable or empty.

## 0.6.23

### Security & Privacy
- **Credential Redaction in Public Config (#242, #252)**: redacted nested proxy URL credentials (`user:••••••@host`) and custom vendor credentials (`apiKey`, `token`, `secret`, `headers.Authorization`) in `publicConfig`; dropped `antigravityClientSecret` from Config schema.
- **Fail-Closed Origin Validation (#341, #374)**: made `isTrustedSettingsRequest` fail-closed against absent origin headers on non-loopback clients; added 403 protection to `GET /config`, `GET /diagnostics`, and `GET /discover-local`.

### Reliability & Concurrency
- **Optimistic Concurrency on Config PUT (#379)**: added revision counter and CAS conflict detection on `PUT /config` returning 409 Conflict when saving from stale client revisions, with automatic draft reload in settings UI.
- **Bounded History & Clean Teardown (#377, #378)**: capped in-memory request `HistoryStore` to 1000 entries with eviction, added `dispose()` method hooked to `ctx.on('dispose')`; effect-bound client settings slots for proper teardown.

### UI & Theme Standards
- **DSH Theme Tokens Migration (#320)**: converted all standalone `rgba(...)` and hex colors in `lib/client.js` to canonical DSH theme tokens (`var(--dsw-alias-state-*)`, `var(--dsw-alias-bg-*)`, `var(--dsw-alias-brand-primary)`), ensuring crisp readability across both light and dark themes.

### Technical Debt & Packaging
- **Modularization & Linter Zero-Debt (#372)**: reduced `lib/index.js` from 861 lines to 415 lines by extracting `lib/adapter-manager.js`, `lib/diagnostics.js`, and `lib/accounts-view.js`; eliminated all 40 linter warnings (`no-unused-vars` enabled as error); wired `healthBadge` into account models and UI; added production route `DELETE /alerts`.
- **Localized Documentation Packaging (#375)**: included `README.ru.md` and `README.zh.md` in `package.json` `files` array for distribution on npm.

## 0.6.22

### Security
- **Cross-site Protection on Read Routes (#371)**: added `isTrustedSettingsRequest(req)` origin check returning 403 Forbidden for cross-site requests (`sec-fetch-site: cross-site`, cross-origin `Origin`/`Referer`) on read endpoints:
  - `GET /dsh-subscriptions/status`
  - `GET /dsh-subscriptions/history`
  - `GET /dsh-subscriptions/telemetry`
  - `GET /dsh-subscriptions/alerts`
  - `GET /dsh-subscriptions/reset-credits`
  Added regression tests in `test/routes-security.test.mjs` covering cross-site rejection and same-origin acceptance.

## 0.6.21

### Bug Fixes
- **Codex Tool Output HTTP 400 Repair (#369)**: mapped messages with `role: "tool"` to `function_call_output` in `codexResponsesBody`, added bidirectional reconciliation for OpenAI Responses protocol (synthesizing outputs for interrupted tool calls and dropping orphan outputs) to prevent vendor 400 errors.
- **Account Proxy Support in `listModels` (#369)**: passed account proxy fetch dispatcher via `pickFetch(this.deps, targetAccount.ref)` in `SubscriptionAdapter.prototype.listModels`, enabling live catalog fetching from geo-blocked regions.
- **Catalog Freshness (#369)**: updated default model list with modern models including GPT-5.6 Luna, GPT-5.3 Codex, and GPT-5.2 Codex.

## 0.6.20

### Performance
- **Immutable Config Snapshot & Hot Path Optimization (#367)**: eliminated expensive `scope.get()` and `structuredClone()` calls from hot request paths and loops, caching an immutable config snapshot invalidated only via `settings/document-updated` or explicit mutation; read config once per operation in `lib/accounts.js`.

## 0.6.19

### Security
- **Cross-site protection on POST /smoke (#359)**: added `isTrustedSettingsRequest(req)` guard to `/smoke` endpoint returning 403 Forbidden for cross-site callers, preventing unauthorized token refreshes and quota consumption.

## 0.6.18

### Security & Hardening
- **Strict Vault Schema & Injection Defense (#360)**: Vault imports now validate declared slot providers, non-negative integer indices, duplicate slots, and strictly reject undeclared credential blob injection.
- **Cascading Fallback Cycle Prevention & Abort Safety (#361)**: Added `visited` tracking set across cascade chains to eliminate infinite loops and `options.signal.aborted` checks to abort cascading when client cancels.
- **Auto-Reconciliation of Orphaned Slots (#362)**: `reconcileSlots` synchronizes discovered provider credentials directly from `ctx.credentials.describe`.
- **Adapter Lifecycle & Timer Teardown (#363)**: Added `adapterDisposed` guard to teardown retry timers and ignore sync tasks after adapter destruction.
- **Health Matrix i18n & UI Localization (#364)**: Localized Health Matrix column headers, health status badges, and plugin item title using `t()` across EN and ZH locales.

## 0.6.17

### Added
- **Cascading Cross-Vendor Fallback (#349)**: Seamless fallback across compatible providers (Claude -> Copilot -> Cursor) when accounts are exhausted or rate limited (opt-in via `cascadingFallback`).
- **Self-Healing Quarantine Warm-up (#350)**: Background warmup probe (`probing` status) verifies expired quarantine slots via `fetchForRef()` before returning to active pool, with exponential backoff on repeated failure.
- **Proactive Quota Alerts & Webhooks (#351)**: Threshold alerts (80%, 90%, 95%) and session expiration notifications with in-memory buffer, `/alerts` endpoint, and async HTTP POST webhook dispatch.
- **Predictive Burn-rate Optimizer & Auto-Pacing (#352)**: Runway calculation and exhaustion risk scoring in `pickAccount()` to dynamically balance token consumption until the quota reset window.
- **Encrypted Vault Export & Import (#353)**: AES-256-GCM encrypted backup and restore for slots and credential blobs via `/vault/export` and `/vault/import`.
- **Health Matrix Overview in UI (#354)**: Real-time health matrix showing latency, health scores, quarantine state, and quota runways in the plugin settings component.
- **Device-Flow OAuth Support (#355)**: Unified device-code authorization endpoints for Copilot and Codex with interactive polling.

## 0.6.16

### Performance & Security Optimization
- **Non-blocking stream initialization (#339)**: `refreshUsage` no longer delays Time To First Chunk (TTFT) by running sequentially before chunks are yielded; it now refreshes asynchronously in the background.
- **Debounced history persistence (#340)**: `HistoryStore` now buffers disk writes with a 1000ms debounce instead of synchronous `writeFileSync` on every completed request.
- **CSRF protection hardening (#341)**: `isTrustedSettingsRequest` now strictly validates `Host` vs `Origin` / `Referer` headers when `sec-fetch-site` is omitted.
- **Smart rotation health weighting (#342)**: `listAccounts` now computes and forwards `healthScore`, re-enabling penalty-aware rotation across account pools.
- **Proxy support for status and smoke checks (#343)**: Background health probes and `/check`, `/smoke` routes now route through the slot's configured `proxyUrl`.
- **GitHub Copilot Device Flow support (#344)**: Connected `deviceStart`, `devicePoll`, and `refresh` to the OAuth route handler, enabling Web UI Copilot authorization.
- **Public exports for forecast and relative time (#345)**: Exported `observeForecast`, `estimateForecast`, and `formatRelativeReset` from root `lib/index.js`.
- **Parallel slot reconciliation (#346)**: Cold-start slot discovery across 160 provider/index combinations now executes in parallel via `Promise.all`.
- **Memory leak prevention (#347)**: Implemented automatic pruning of expired entries in `sessionPins` and reset-credit `challenges`.

## 0.6.15

### Fixed
- **Settings reachable again on the plugin's own page**: the current DSH core
  (0.1.6-alpha.2) renders a plugin's configuration page only for entries registered
  in the plugin-list seat `plugins.item`. The view-aware card is now registered there
  (`id: 'dsh-subscriptions'`, order 60, static label); the row seat and the legacy
  `settings.plugin.item` card stay as fallbacks.

## 0.6.14

### Fixed
- **Settings reachable again**: the card registered into `settings.plugin.item`, a
  slot the current DSH core (0.1.6-alpha.2) no longer renders, so the plugin's
  settings were unreachable. The surface now registers into the Plugins page row
  seat `plugins.row.config`, keyed
  `@goodandready/dsh-subscriptions#dsh-subscriptions`
  (`rowConfigKey(package, rowId)`): the plugin's row gains a configure control whose
  page is the settings form (`view: 'page'`, open and without our card chrome — the
  host page draws the title, icon, crumb and padding) plus a one-line state for
  `view: 'summary'`. The legacy seat stays registered as a fallback for older cores.

### Added
- This changelog.
