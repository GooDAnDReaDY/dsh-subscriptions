/**
 * #1189: starter templates for the generic OpenAI-compatible provider wizard.
 * These are API-key providers, not subscriptions; the wizard copies the shape
 * into `customVendors`, and the user supplies the credential per account.
 */
export const PROVIDER_CATALOG = [
  {
    id: 'openrouter',
    displayName: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    authStyle: 'bearer',
    models: ['openai/gpt-4o-mini', 'anthropic/claude-3.5-sonnet'],
    note: 'API key from openrouter.ai/keys',
  },
  {
    id: 'deepseek',
    displayName: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    authStyle: 'bearer',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    note: 'API key from platform.deepseek.com',
  },
  {
    id: 'groq',
    displayName: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    authStyle: 'bearer',
    models: ['llama-3.3-70b-versatile'],
    note: 'API key from console.groq.com',
  },
  {
    id: 'together',
    displayName: 'Together AI',
    baseUrl: 'https://api.together.xyz/v1',
    authStyle: 'bearer',
    models: ['meta-llama/Llama-3.3-70B-Instruct-Turbo'],
    note: 'API key from api.together.ai',
  },
]

export function listProviderCatalog() {
  return PROVIDER_CATALOG.map((entry) => ({ ...entry, models: entry.models.slice() }))
}
