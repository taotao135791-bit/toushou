import { STEP_FUN_PRESETS } from './stepFunPresets'

export const KIMI_OPEN_PLATFORM_CHINA_URL = 'https://api.moonshot.cn/v1'
export const MANAGED_API_PRESETS = [
  ...STEP_FUN_PRESETS,
  { id: 'moonshot-cn', baseUrl: KIMI_OPEN_PLATFORM_CHINA_URL }
] as const

export type ManagedApiPreset = typeof MANAGED_API_PRESETS[number]

export function managedApiPreset(id: string): ManagedApiPreset | undefined {
  return MANAGED_API_PRESETS.find(preset => preset.id === id)
}
