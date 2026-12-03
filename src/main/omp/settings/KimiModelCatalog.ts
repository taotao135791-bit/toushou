import { KIMI_OPEN_PLATFORM_CHINA_URL } from '../../../shared/managedApiPresets'
import type { RuntimeModelInfo } from '../../../shared/types'
import type { NativeModelThinking } from '../modelThinking'

const CHAT_COMPLETIONS = 'openai-completions'
const KIMI_OPEN_PLATFORM_GLOBAL_URL = 'https://api.moonshot.ai/v1'
const codeUrls = new Map([
  ['kimi-code', 'https://api.kimi.com/coding/v1'],
  ['kimi-code-global', 'https://api.kimi.ai/coding/v1']
])
type ModelRoute = Pick<RuntimeModelInfo, 'provider' | 'id' | 'baseUrl' | 'api'>

// https://platform.kimi.com/docs/models
const openPlatformModels = [
  { id: 'kimi-k3', name: 'Kimi K3' },
  { id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro' },
  { id: 'kimi-k3.1-pro-highspeed', name: 'Kimi K3.1 Pro Highspeed' }
]
const unavailableToNewUsers = new Set([
  'kimi-k2.7-code', 'kimi-k2.7-code-highspeed', 'kimi-k2.6', 'kimi-k2.5',
  'kimi-k2-0905-preview', 'kimi-k2-0711-preview', 'kimi-k2-turbo-preview',
  'kimi-k2-thinking', 'kimi-k2-thinking-turbo', 'kimi-latest', 'kimi-thinking-preview',
  'moonshot-v1-auto', 'moonshot-v1-8k', 'moonshot-v1-32k', 'moonshot-v1-128k',
  'moonshot-v1-8k-vision-preview', 'moonshot-v1-32k-vision-preview', 'moonshot-v1-128k-vision-preview'
])

// https://www.kimi.com/code/docs/kimi-code/models.html
const codeDefaultLevels = new Map<string, 'high' | 'max'>([
  ['k3', 'high'], ['k3-256k', 'high'], ['k3.1-pro', 'high'], ['k3.1-pro-highspeed', 'high'], ['kimi-for-coding', 'max']
])

function usesKimiOpenPlatform(model: ModelRoute): boolean {
  if (model.api !== CHAT_COMPLETIONS) return false
  const baseUrl = model.baseUrl?.replace(/\/+$/, '')
  return (model.provider === 'moonshot' && (baseUrl === KIMI_OPEN_PLATFORM_GLOBAL_URL || baseUrl === KIMI_OPEN_PLATFORM_CHINA_URL)) ||
    (model.provider === 'moonshot-cn' && baseUrl === KIMI_OPEN_PLATFORM_CHINA_URL)
}

function usesKimiCode(model: ModelRoute): boolean {
  const url = codeUrls.get(model.provider)
  return url !== undefined && model.api === CHAT_COMPLETIONS && model.baseUrl?.replace(/\/+$/, '') === url
}

export function isFixedKimiCodeThinking(model: ModelRoute): boolean {
  return model.id === 'kimi-for-coding-highspeed' && usesKimiCode(model)
}

export function kimiOpenPlatformChinaModels(): RuntimeModelInfo[] {
  return openPlatformModels.map(model => ({
    ...model,
    provider: 'moonshot-cn',
    selector: `moonshot-cn/${model.id}`,
    api: CHAT_COMPLETIONS,
    baseUrl: KIMI_OPEN_PLATFORM_CHINA_URL,
    input: ['text', 'image'],
    contextWindow: 1_048_576,
    maxTokens: 131_072,
    reasoning: true,
    thinking: ['low', 'high', 'max'],
    thinkingRequired: true
  }))
}

export function isLegacyKimiOpenPlatformModel(model: RuntimeModelInfo): boolean {
  return usesKimiOpenPlatform(model) && unavailableToNewUsers.has(model.id)
}

export function kimiModelThinking(model: ModelRoute): NativeModelThinking | undefined {
  if (usesKimiOpenPlatform(model) && openPlatformModels.some(row => row.id === model.id)) {
    return k3Thinking('max')
  }
  const defaultLevel = codeDefaultLevels.get(model.id)
  if (defaultLevel && usesKimiCode(model)) {
    // OMP 19.3 retains the selected model by clamping Off for these routes.
    // Kimi Code would otherwise reroute the non-Pro IDs to another model.
    return k3Thinking(defaultLevel)
  }
}

function k3Thinking(defaultLevel: 'high' | 'max'): NativeModelThinking {
  return { mode: 'effort', efforts: ['low', 'high', 'max'], defaultLevel, requiresEffort: true, effortMap: { max: 'max' } }
}
