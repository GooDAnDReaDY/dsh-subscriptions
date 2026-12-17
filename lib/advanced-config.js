/**
 * #1207/#1214: the advanced routing policy is validated at load and save time,
 * not by exotic schema nodes. dsh 0.3 host settings stops mounting effects when
 * Config contains z.dict, so the shape is checked here instead.
 */
import { validateEquivalents } from './model-equivalence.js'
import { validateBudgets } from './budget-guard.js'

const TASK_ROUTING = new Set(['off', 'warn', 'strict'])

/**
 * @param {any} config
 * @returns {any} the same policy with normalized advanced fields
 */
export function validateAdvancedConfig(config = {}) {
  const value = config && typeof config === 'object' ? config : {}
  const taskRouting = String(value.taskRouting || 'off')
  if (!TASK_ROUTING.has(taskRouting)) {
    throw new Error('taskRouting must be off, warn or strict')
  }
  return {
    ...value,
    taskRouting,
    modelEquivalents: validateEquivalents(value.modelEquivalents),
    budgets: validateBudgets(value.budgets),
  }
}
