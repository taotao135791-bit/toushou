export const STEP_FUN_PRESETS = [
  { id: 'stepfun-cn', baseUrl: 'https://api.stepfun.com/v1', plan: false },
  { id: 'step-plan-cn', baseUrl: 'https://api.stepfun.com/step_plan/v1', plan: true }
] as const

export type StepFunPreset = typeof STEP_FUN_PRESETS[number]
export const STEP_FUN_API = 'openai-completions'
