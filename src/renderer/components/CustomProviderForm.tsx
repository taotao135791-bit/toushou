import { useId, useState } from 'react'
import type { CustomProviderApi, CustomProviderModelSpec, RuntimeModelInfo } from '@shared/types'
import { GENERIC_CUSTOM_PROVIDER_APIS, isCustomProviderApi } from '@shared/modelCatalog'
import { useT } from '../i18n'
import CustomProviderModelPicker, { CustomProviderModelOptions } from './CustomProviderModelPicker'
import JellyToggle from './effects/JellyToggle'

export interface CustomProviderFormState {
  /** Only preset connections and edits carry a provider ID. */
  id: string
  baseUrl: string
  api: string
  authNone: boolean
  apiKey: string
  hasStoredKey: boolean
  discovery: boolean
  showCustomIds: boolean
  modelsText: string
  modelDetails: Map<string, CustomProviderModelSpec>
  modelId: string
  modelOptions: Pick<CustomProviderModelSpec, 'input' | 'contextWindow' | 'reasoning'>
}

const fieldClass = 'h-9 w-full min-w-0 rounded-lg border border-line bg-ink-850 px-2.5 text-[12.5px] text-cream placeholder:text-cream-faint focus:border-ink-600 disabled:opacity-40'
const labelClass = 'block min-w-0 space-y-1 text-xs text-cream-dim'
const buttonClass = 'focus-ring rounded-full border border-line px-3 py-1.5 text-[12px] text-cream-dim transition-colors hover:border-ink-600 hover:text-cream disabled:opacity-40'

const protocolLabel = {
  'openai-completions': 'settings.customProviderProtocolChat',
  'openai-responses': 'settings.customProviderProtocolResponses',
  'anthropic-messages': 'settings.customProviderProtocolAnthropic',
  'google-generative-ai': 'settings.customProviderProtocolGemini'
} as const satisfies Record<CustomProviderApi, string>

export default function CustomProviderForm({ form, presets, saving, issue, canSubmit, error, keyNote, onChange, onCancel, onSave }: {
  form: CustomProviderFormState
  presets: ReadonlyMap<string, RuntimeModelInfo>
  saving: boolean
  issue: string | null
  canSubmit: boolean
  error: string | null
  keyNote: boolean
  onChange: (patch: Partial<CustomProviderFormState>) => void
  onCancel: () => void
  onSave: () => void
}) {
  const t = useT()
  const modelHintId = useId()
  const [advanced, setAdvanced] = useState(() => form.authNone || form.discovery)
  const manual = !form.id
  const google = form.api === 'google-generative-ai'
  const protocols: readonly string[] = GENERIC_CUSTOM_PROVIDER_APIS
  const modelId = form.modelId.trim()
  return (
    <form aria-label={t('settings.customProviderConfiguration')} className="space-y-3 py-3" noValidate
      onSubmit={event => { event.preventDefault(); if (canSubmit) onSave() }}>
      {manual && !form.discovery && (
        <div className="space-y-1">
          <label className={labelClass}>
            <span>{t('settings.customProviderModelName')}</span>
            <input value={form.modelId} onChange={e => onChange({ modelId: e.target.value })}
              placeholder="vendor/model-name" spellCheck={false} autoComplete="off" autoFocus required
              disabled={saving} aria-describedby={modelHintId} className={`${fieldClass} font-mono`} />
          </label>
          <p id={modelHintId} className="text-[11px] text-cream-faint">{t('settings.customProviderModelNameHint')}</p>
        </div>
      )}
      <div className="grid gap-3 xl:grid-cols-[minmax(0,1fr)_minmax(0,16rem)]">
        <label className={labelClass}>
          <span>{t('settings.customProviderBaseUrl')}</span>
          <input type="url" value={form.baseUrl} onChange={e => onChange({ baseUrl: e.target.value })}
            disabled={saving} placeholder="https://api.example.com/v1" spellCheck={false} autoComplete="off"
            required className={`${fieldClass} font-mono`} />
        </label>
        <label className={labelClass}>
          <span>{t('settings.customProviderApi')}</span>
          <select value={form.api} disabled={saving || !isCustomProviderApi(form.api)}
            aria-label={t('settings.customProviderApi')} className={fieldClass}
            onChange={e => onChange({ api: e.target.value, ...(e.target.value === 'google-generative-ai' ? { discovery: false, authNone: false } : {}) })}>
            {GENERIC_CUSTOM_PROVIDER_APIS.map(api => <option key={api} value={api}>{t(protocolLabel[api])}</option>)}
            {!protocols.includes(form.api) && <option value={form.api}>
              {isCustomProviderApi(form.api) ? t(protocolLabel[form.api]) : form.api}
            </option>}
          </select>
        </label>
      </div>
      <label className={labelClass}>
        <span>{t('settings.apiKey')}</span>
        <input type="password" value={form.apiKey} onChange={e => onChange({ apiKey: e.target.value })}
          disabled={saving || form.authNone} required={!form.authNone && !form.hasStoredKey}
          autoComplete="off" placeholder={form.hasStoredKey ? t('settings.customProviderKeyKeep') : t('settings.apiKeyPlaceholder')}
          className={fieldClass} />
      </label>
      {keyNote && <p className="text-[11px] text-cream-faint">{t('settings.customModelKeyNote')}</p>}

      {!manual && !form.discovery && isCustomProviderApi(form.api) && (
        <CustomProviderModelPicker presets={presets} text={form.modelsText} details={form.modelDetails}
          disabled={saving} custom={form.showCustomIds}
          onCustomChange={showCustomIds => onChange({ showCustomIds })}
          onText={modelsText => onChange({ modelsText })}
          onDetails={model => onChange({ modelDetails: new Map(form.modelDetails).set(model.id, model) })} />
      )}
      <details className="border-t border-line/60 pt-2" open={advanced} onToggle={e => setAdvanced(e.currentTarget.open)}>
        <summary className="focus-ring cursor-pointer rounded py-1 text-xs text-cream-dim">
          {t('settings.customProviderAdvanced')}
        </summary>
        <div className="space-y-2.5 pt-2">
          <div className="flex flex-wrap items-center gap-2 text-xs text-cream-dim">
            <JellyToggle size="sm" checked={form.authNone} onChange={authNone => onChange({ authNone })}
              disabled={saving || (google && !form.authNone)} aria-label={t('settings.customProviderAuthNone')} />
            <span>{t('settings.customProviderAuthNone')}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-cream-dim">
            <JellyToggle size="sm" checked={form.discovery} onChange={discovery => onChange({ discovery })}
              disabled={saving || (google && !form.discovery)} aria-label={t('settings.customProviderDiscovery')} />
            <span>{t('settings.customProviderDiscovery')}</span>
          </div>
          {manual && !form.discovery && (
            <CustomProviderModelOptions model={{ id: modelId, name: modelId, ...form.modelOptions }} disabled={saving}
              onDetails={({ input, contextWindow, reasoning }) => onChange({ modelOptions: { input, contextWindow, reasoning } })} />
          )}
        </div>
      </details>

      {issue && <p className="text-xs text-amber-600 dark:text-amber-400">{issue}</p>}
      {error && <p role="alert" className="text-xs text-red-500">{error}</p>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <button type="button" onClick={onCancel} disabled={saving} className={buttonClass}>{t('settings.customProviderCancel')}</button>
        <button type="submit" disabled={!canSubmit} className={`${buttonClass} bg-ink-800 font-medium text-cream`}>
          {saving ? t('settings.saving') : t('settings.customProviderSave')}
        </button>
      </div>
    </form>
  )
}
