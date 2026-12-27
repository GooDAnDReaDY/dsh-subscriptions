import { POLICY_SCHEMA_VERSION } from './policy-bundles.js'

const ROLES = {
  flagship: { provider: 'codex' },
  coding: { provider: 'claude' },
  fast: { provider: 'grok' },
  reasoning: { provider: 'antigravity' },
  local: { provider: 'ollama' },
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

const TEMPLATES = [
  {
    id: 'budget-saver',
    name: 'Budget Saver',
    description: 'Prefer fast and local models, use strict task routing and keep per-provider budgets tight.',
    bundle: {
      schemaVersion: POLICY_SCHEMA_VERSION,
      meta: { name: 'budget-saver', description: 'Cost-conscious coding setup', author: 'dsh-subscriptions', minPluginVersion: '0.9.0' },
      roles: ROLES,
      policy: {
        routingRules: [{ provider: 'codex', pattern: '*', account: 'flagship' }],
        taskRouting: 'warn',
        scheduleRules: [{ provider: 'ollama', account: 'local', from: 0, to: 1439, days: [], tzOffsetMinutes: 0 }],
        routingPresets: [{
          name: 'fast', provider: 'grok', model: 'grok-fast', effort: 'low', account: 'fast',
          accountPattern: '', fallbackChain: ['ollama'],
        }],
        modelEquivalence: { 'gpt-5': { ollama: 'qwen2.5-coder', grok: 'grok-fast' }, 'claude-sonnet-5': { grok: 'grok-fast', ollama: 'qwen2.5-coder' } },
        quotaPlan: { codex: { dailyTokens: 200000, sessionCost: 2 }, claude: { dailyTokens: 200000, sessionCost: 2 } },
        experienceMode: 'balanced',
      },
    },
  },
  {
    id: 'night-marathon',
    name: 'Night Marathon',
    description: 'Switch pools by time window and reserve quota for long coding sessions.',
    bundle: {
      schemaVersion: POLICY_SCHEMA_VERSION,
      meta: { name: 'night-marathon', description: 'Time-of-day pool rotation for long sessions', author: 'dsh-subscriptions', minPluginVersion: '0.9.0' },
      roles: ROLES,
      policy: {
        routingRules: [{ provider: 'claude', pattern: '*', account: 'coding' }],
        taskRouting: 'strict',
        scheduleRules: [
          { provider: 'claude', account: 'coding', from: 1320, to: 480, days: [0, 1, 2, 3, 4, 5, 6], tzOffsetMinutes: 0 },
          { provider: 'codex', account: 'flagship', from: 480, to: 1320, days: [0, 1, 2, 3, 4, 5, 6], tzOffsetMinutes: 0 },
        ],
        routingPresets: [{
          name: 'night-coding', provider: 'claude', model: 'claude-sonnet-5', effort: 'high', account: 'coding',
          accountPattern: '', fallbackChain: ['codex', 'antigravity'],
        }],
        modelEquivalence: { 'claude-sonnet-5': { codex: 'gpt-5', ollama: 'qwen2.5-coder' } },
        quotaPlan: { claude: { dailyTokens: 900000, sessionCost: 12 }, codex: { dailyTokens: 900000, sessionCost: 12 } },
        experienceMode: 'power',
      },
    },
  },
  {
    id: 'max-reliability',
    name: 'Max Reliability',
    description: 'Wide cross-vendor cascades and aggressive fallback for uninterrupted work.',
    bundle: {
      schemaVersion: POLICY_SCHEMA_VERSION,
      meta: { name: 'max-reliability', description: 'Broad fallback graph and permissive task routing', author: 'dsh-subscriptions', minPluginVersion: '0.9.0' },
      roles: ROLES,
      policy: {
        routingRules: [],
        taskRouting: 'warn',
        scheduleRules: [],
        routingPresets: [
          { name: 'reliable-cloud', provider: 'claude', model: 'claude-sonnet-5', effort: 'high', account: 'coding', accountPattern: '', fallbackChain: ['codex', 'antigravity', 'grok'] },
          { name: 'reliable-fast', provider: 'grok', model: 'grok-fast', effort: 'low', account: 'fast', accountPattern: '', fallbackChain: ['codex', 'claude', 'ollama'] },
        ],
        modelEquivalence: {
          'claude-sonnet-5': { codex: 'gpt-5', antigravity: 'gemini-2.5-pro', grok: 'grok-fast' },
          'gpt-5': { claude: 'claude-sonnet-5', antigravity: 'gemini-2.5-pro', grok: 'grok-fast' },
        },
        quotaPlan: {},
        experienceMode: 'power',
      },
    },
  },
  {
    id: 'local-first',
    name: 'Local First',
    description: 'Prefer local Ollama requests and fall back to cloud subscriptions only for complex tasks.',
    bundle: {
      schemaVersion: POLICY_SCHEMA_VERSION,
      meta: { name: 'local-first', description: 'Privacy-oriented local-first routing', author: 'dsh-subscriptions', minPluginVersion: '0.9.0' },
      roles: ROLES,
      policy: {
        routingRules: [{ provider: 'ollama', pattern: '*', account: 'local' }],
        taskRouting: 'warn',
        scheduleRules: [{ provider: 'ollama', account: 'local', from: 0, to: 1439, days: [], tzOffsetMinutes: 0 }],
        routingPresets: [{
          name: 'local-code', provider: 'ollama', model: 'qwen2.5-coder', effort: 'low', account: 'local',
          accountPattern: '', fallbackChain: ['codex', 'claude'],
        }],
        modelEquivalence: { 'gpt-5': { ollama: 'qwen2.5-coder', codex: 'gpt-5' }, 'claude-sonnet-5': { ollama: 'qwen2.5-coder', claude: 'claude-sonnet-5' } },
        quotaPlan: {},
        experienceMode: 'balanced',
      },
    },
  },
]

export function getPolicyTemplates() {
  return TEMPLATES.map((entry) => ({
    id: entry.id,
    name: entry.name,
    description: entry.description,
    bundle: clone(entry.bundle),
  }))
}

export function findPolicyTemplate(id) {
  const key = String(id || '').trim().toLowerCase()
  const found = TEMPLATES.find((entry) => entry.id.toLowerCase() === key)
  return found ? { id: found.id, name: found.name, description: found.description, bundle: clone(found.bundle) } : null
}
