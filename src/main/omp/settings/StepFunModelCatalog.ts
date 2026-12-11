import { STEP_FUN_API, type StepFunPreset } from '../../../shared/stepFunPresets'
import type { RuntimeModelInfo } from '../../../shared/types'

type ModelSpec = Pick<RuntimeModelInfo, 'id' | 'name' | 'input' | 'contextWindow' | 'maxTokens' | 'thinking'>
const standardEfforts = ['low', 'medium', 'high']

// https://platform.stepfun.com/docs/zh/step-plan/integrations/reasoning-api
// https://platform.stepfun.com/docs/zh/api-reference/chat/chat-completion-create
const openPlatformModels: ModelSpec[] = [
  { id: 'step-5', name: 'Step 5', input: ['text', 'image'], contextWindow: 1_000_000, maxTokens: 64_000,
    thinking: [...standardEfforts, 'xhigh', 'max'] },
  { id: 'step-5-preview', name: 'Step 5 Preview', input: ['text', 'image'], contextWindow: 1_000_000, maxTokens: 64_000,
    thinking: standardEfforts },
  { id: 'step-3.7-flash', name: 'Step 3.7 Flash', input: ['text', 'image'], contextWindow: 256_000, thinking: standardEfforts },
  { id: 'step-3.5-flash-2603', name: 'Step 3.5 Flash 2603', input: ['text'], contextWindow: 256_000, thinking: ['low', 'high'] },
  { id: 'step-3.5-flash', name: 'Step 3.5 Flash', input: ['text'], contextWindow: 256_000, thinking: standardEfforts }
]

// The router can choose Step 3.7 Flash. Use its smaller window for compaction.
const router: ModelSpec = { id: 'step-router-v1', name: 'Step Router V1', input: ['text'], contextWindow: 256_000,
  maxTokens: 64_000, thinking: [] }

export function stepFunPresetModels(preset: StepFunPreset): RuntimeModelInfo[] {
  const rows = preset.plan ? [...openPlatformModels, router] : openPlatformModels
  return rows.map(row => ({
    ...row, provider: preset.id, selector: `${preset.id}/${row.id}`, api: STEP_FUN_API, baseUrl: preset.baseUrl,
    reasoning: row.thinking.length > 0
  }))
}
