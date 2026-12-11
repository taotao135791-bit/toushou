import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import type { RuntimeModelInfo } from '@shared/types'
import { useAppStore } from '../store'
import CurrentOmpSettings from './CurrentOmpSettings'
import ModelThinkingPicker from './ModelThinkingPicker'

declare global {
  interface Window {
    modelSettingsCatalog: RuntimeModelInfo[]
    showThinkingPicker: (sessionId: string) => void
    updateThinkingPickerModel: (sessionId: string) => void
  }
}

const catalog = window.modelSettingsCatalog
useAppStore.setState({
  language: 'en',
  runtimeOverview: {
    profile: 'current', machineSkillsState: 'disabled',
    providers: [...new Set(catalog.map(m => m.provider))].map(id => ({ id, name: id, authenticated: false, available: true })),
    capabilities: { providers: 'supported', nativeLogin: 'unsupported', logout: 'supported', modelCatalog: 'supported',
      defaultModelConfig: 'supported', defaultThinkingConfig: 'supported', machineSkillsConfig: 'supported' },
    modelState: { defaultModel: 'vendor/team/photo', defaultModelExplicit: true, defaultThinkingLevel: 'auto' }
  },
  runtimeModelCatalog: catalog,
  runtimeModels: [
    { ...catalog[0], provider: 'relay', selector: 'relay/team/photo', input: ['text'], contextWindow: 131072 },
    ...catalog.filter(model => model.thinkingRequired)
  ],
  loadRuntimeOverview: async () => {},
  loadRuntimeModels: async () => {},
  loadRuntimeModelCatalog: async () => {}
})
const root = createRoot(document.getElementById('root')!)
root.render(<CurrentOmpSettings />)

window.showThinkingPicker = sessionId => {
  useAppStore.setState({ currentSessionId: sessionId })
  root.render(<MemoryRouter><ModelThinkingPicker sessionId={sessionId} /></MemoryRouter>)
}
window.updateThinkingPickerModel = sessionId => {
  useAppStore.getState().applySessionEvent({ type: 'model_changed', sessionId })
}
