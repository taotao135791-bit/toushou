import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, Pencil, Plus, Trash2, X } from 'lucide-react'
import {
  CustomProviderApi,
  CustomProviderError,
  CustomProviderInfo,
  CustomProviderSpec,
  CustomProvidersListResult,
  RuntimeModelInfo
} from '@shared/types'
import { GENERIC_CUSTOM_PROVIDER_APIS, isCustomProviderApi, matchesCatalogEndpoint } from '@shared/modelCatalog'
import { STEP_FUN_API } from '@shared/stepFunPresets'
import { managedApiPreset } from '@shared/managedApiPresets'
import { useAppStore } from '../store'
import { useT } from '../i18n'
import { parseModelsText } from './CustomProviderModelPicker'
import CustomProviderForm, { type CustomProviderFormState } from './CustomProviderForm'

const emptyForm = (): CustomProviderFormState => ({
  id: '',
  baseUrl: '',
  api: 'openai-completions',
  authNone: false,
  apiKey: '',
  hasStoredKey: false,
  discovery: false,
  modelDetails: new Map(),
  modelId: '',
  modelOptions: {},
  modelsText: '',
  showCustomIds: false
})

const formFromProvider = (p: CustomProviderInfo): CustomProviderFormState => ({
  id: p.id,
  baseUrl: p.baseUrl,
  api: p.api || 'openai-completions',
  authNone: p.authNone,
  apiKey: '',
  hasStoredKey: p.hasKey,
  discovery: p.discovery,
  showCustomIds: false,
  modelId: '',
  modelOptions: {},
  modelDetails: new Map(p.models.map(m => [m.id, m])),
  modelsText: p.models.map((m) => (m.name && m.name !== m.id ? `${m.id} ${m.name}` : m.id)).join('\n')
})

function presetEndpoint(catalog: RuntimeModelInfo[], id: string) {
  const entry = catalog.find(m => m.provider === id && m.baseUrl && isCustomProviderApi(m.api))
  return entry?.baseUrl && entry.api ? { baseUrl: entry.baseUrl, api: entry.api } : undefined
}

function openProviderForm(id: string, catalog: RuntimeModelInfo[], existing?: CustomProviderInfo): CustomProviderFormState {
  if (!existing) return { ...emptyForm(), id, ...presetEndpoint(catalog, id) }
  const next = formFromProvider(existing)
  const native = catalog.find(m => m.provider === id && (!existing.api || m.api === existing.api) &&
    (!existing.baseUrl || m.baseUrl?.replace(/\/+$/, '') === existing.baseUrl.replace(/\/+$/, '')))
  return { ...next, api: existing.api || native?.api || next.api, baseUrl: existing.baseUrl || native?.baseUrl || '' }
}

export default function CustomProvidersSection({ listing, refresh, requestedProvider, onRequestHandled }: {
  listing: CustomProvidersListResult | null
  refresh: () => Promise<void>
  requestedProvider: { id?: string } | null
  onRequestHandled: () => void
}) {
  const catalog = useAppStore(s => s.runtimeModelCatalog)
  const sectionRef = useRef<HTMLElement>(null)
  const overview = useAppStore((s) => s.runtimeOverview)
  const loadRuntimeOverview = useAppStore((s) => s.loadRuntimeOverview)
  const loadRuntimeModels = useAppStore((s) => s.loadRuntimeModels)
  const t = useT()

  const providers = listing?.ok ? listing.providers.filter(provider => {
    const preset = managedApiPreset(provider.id)
    return !preset || provider.api !== STEP_FUN_API || provider.baseUrl.replace(/\/+$/, '') !== preset.baseUrl
  }) : []
  const readError = listing !== null && !listing.ok
  const [form, setForm] = useState<CustomProviderFormState | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)

  useEffect(() => {
    if (!requestedProvider || !listing) return
    const id = requestedProvider.id
    if (id) {
      const existing = listing.ok ? listing.providers.find(p => p.id === id) : undefined
      setForm(current => ({
        ...(current?.id === id ? current : openProviderForm(id, catalog, existing)),
        showCustomIds: true
      }))
    } else {
      setForm(emptyForm())
    }
    setError(null)
    setNotice(null)
    onRequestHandled()
    sectionRef.current?.scrollIntoView({ block: 'start' })
  }, [requestedProvider, listing, catalog, onRequestHandled])

  const id = form?.id
  const api = form?.api
  const baseUrl = form?.baseUrl
  const models = form?.modelDetails
  const presets = useMemo(() => {
    const matching = new Map<string, RuntimeModelInfo>()
    if (!id || !api || !baseUrl) return matching
    for (const entry of catalog) {
      if (entry.provider === id && !models?.get(entry.id)?.hasCustomTransport &&
          matchesCatalogEndpoint(entry, { id, api, baseUrl })) {
        matching.set(entry.id, entry)
      }
    }
    return matching
  }, [id, api, baseUrl, catalog, models])
  const nativeEndpoint = id ? presetEndpoint(catalog, id) : undefined
  const formIssue = !form ? null
    : !isCustomProviderApi(form.api) ? t('settings.providerCatalogOnly')
    : (!GENERIC_CUSTOM_PROVIDER_APIS.some(protocol => protocol === form.api) || (form.id === 'google' && form.api === 'google-generative-ai')) &&
        !catalog.some(entry => matchesCatalogEndpoint(entry, form)) ? t('settings.providerNativeEndpoint')
    : null
  const modelsToSave = form && !form.discovery
    ? id
      ? parseModelsText(form.modelsText).map(row => ({ ...form.modelDetails.get(row.id), ...row }))
      : form.modelId.trim()
        ? [{ ...form.modelOptions, id: form.modelId.trim(), name: form.modelId.trim() }]
        : []
    : []
  const canSubmit = !!form && !saving && !formIssue && !!form.baseUrl.trim() &&
    (form.authNone || form.hasStoredKey || !!form.apiKey.trim()) && (form.discovery || modelsToSave.length > 0)

  // models.yml is a current-omp mechanism; legacy pi never shows this section.
  if (overview?.profile !== 'current') return null

  const errorText = (code: CustomProviderError): string => {
    switch (code) {
      case 'verify-failed':
        return t('settings.customProviderVerifyFailed')
      case 'invalid-id':
        return t('settings.customProviderInvalidId')
      case 'invalid-base-url':
        return t('settings.customProviderInvalidBaseUrl')
      case 'invalid-api-key':
        return t('settings.customProviderInvalidApiKey')
      case 'invalid-models':
        return t('settings.customProviderInvalidModels')
      case 'invalid-api':
        return t('settings.customProviderInvalidApi')
      default:
        return t('settings.customProviderSaveFailed')
    }
  }

  const buildSpec = (f: CustomProviderFormState, api: CustomProviderApi): CustomProviderSpec => ({
    ...(f.id && { id: f.id }),
    baseUrl: f.baseUrl.trim(),
    api,
    apiKey: f.apiKey.trim() || undefined,
    authNone: f.authNone,
    discovery: f.discovery,
    models: modelsToSave
  })

  const save = async () => {
    if (!form || !isCustomProviderApi(form.api) || !canSubmit) return
    setSaving(true)
    setError(null)
    setNotice(null)
    try {
      const res = await window.electronAPI.customProvidersSave(buildSpec(form, form.api))
      if (!res.ok) {
        setError(errorText(res.error))
        return
      }
      setForm(null)
      setSaved(true)
      setTimeout(() => setSaved(false), 1500)
      if (!res.verified) setNotice(t('settings.customProviderSavedUnverified'))
      await refresh()
      // Refresh both settings and the model picker after a successful save.
      await loadRuntimeOverview(true)
      await loadRuntimeModels()
    } catch {
      setError(t('settings.customProviderSaveFailed'))
    } finally {
      setSaving(false)
    }
  }

  const remove = async (id: string) => {
    if (deleting) return
    setDeleting(true)
    setError(null)
    const res = await window.electronAPI.customProvidersDelete(id)
    setDeleting(false)
    setConfirmDeleteId(null)
    if (res.ok) {
      await refresh()
      await loadRuntimeOverview(true)
      await loadRuntimeModels()
    } else {
      setError(t('settings.saveFailed', { error: res.error ?? 'failed' }))
    }
  }

  const patchForm = (patch: Partial<CustomProviderFormState>) => setForm((f) => (f ? { ...f, ...patch } : f))

  const buttonCls =
    'flex items-center gap-1.5 rounded-full border border-line px-3 py-1.5 text-[12px] text-cream-dim transition-colors hover:border-ink-600 hover:text-cream disabled:opacity-40'

  return (
    <section ref={sectionRef} className="overflow-hidden rounded-[16px] border border-line bg-ink-850 shadow-card">
      <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
        <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-cream-faint">
          {t('settings.customProviders')}
        </span>
        {!form && (
          <button onClick={() => { setForm(emptyForm()); setError(null); setNotice(null) }} className={buttonCls}>
            <Plus size={12} />
            {t('settings.customProviderAdd')}
          </button>
        )}
      </div>

      <div className="divide-y divide-line/60 px-4">
        {readError && (
          <p role="alert" className="py-2.5 text-[11px] leading-relaxed text-red-500">
            {t('settings.customProvidersReadError')}
          </p>
        )}

        {!readError && providers.length === 0 && !form && (
          <p className="py-3 text-xs text-cream-faint">{t('settings.customProvidersEmpty')}</p>
        )}

        {providers.map((p) => (
          <div key={p.id} className="flex items-center justify-between gap-3 py-3">
            <div className="min-w-0">
              <div className="truncate text-[13px] text-cream">
                {p.models[0]?.name || p.models[0]?.id || p.baseUrl || t('settings.customProviders')}
              </div>
              <div className="truncate text-[11px] text-cream-faint">
                {p.baseUrl} ·{' '}
                {p.discovery
                  ? t('settings.customProviderAutoModels')
                  : t('settings.customProviderModelCount', { count: p.models.length })}
              </div>
            </div>
            <span className="flex shrink-0 items-center gap-2">
              <button
                onClick={() => { setForm(openProviderForm(p.id, catalog, p)); setError(null); setNotice(null) }}
                disabled={deleting}
                title={t('settings.customProviderEdit')}
                className="text-cream-faint transition-colors hover:text-cream disabled:opacity-40"
              >
                <Pencil size={13} />
              </button>
              {confirmDeleteId === p.id ? (
                <>
                  <button
                    onClick={() => void remove(p.id)}
                    disabled={deleting}
                    className="text-[11px] font-medium text-red-500 hover:underline disabled:opacity-40"
                  >
                    {t('settings.customProviderDeleteConfirm')}
                  </button>
                  <button
                    onClick={() => setConfirmDeleteId(null)}
                    className="text-cream-faint transition-colors hover:text-cream"
                  >
                    <X size={13} />
                  </button>
                </>
              ) : (
                <button
                  onClick={() => setConfirmDeleteId(p.id)}
                  disabled={deleting}
                  title={t('settings.customProviderDelete')}
                  className="text-cream-faint transition-colors hover:text-red-500 disabled:opacity-40"
                >
                  <Trash2 size={13} />
                </button>
              )}
            </span>
          </div>
        ))}

        {form && (
          <CustomProviderForm key={form.id} form={form} presets={presets} saving={saving} issue={formIssue}
            canSubmit={canSubmit} error={error}
            keyNote={!!nativeEndpoint && !form.hasStoredKey && form.baseUrl === nativeEndpoint.baseUrl}
            onChange={patchForm} onSave={() => void save()} onCancel={() => { setForm(null); setError(null) }} />
        )}
      </div>

      <div className="border-t border-line/60 px-4 py-3">
        {saved && (
          <span className="mb-1 flex items-center gap-1 text-xs font-medium text-emerald-600 dark:text-emerald-400">
            <Check size={11} />
            {t('settings.saved')}
          </span>
        )}
        {!form && error && <p role="alert" className="mb-1 text-xs text-red-500">{error}</p>}
        {notice && <p className="mb-1 text-xs text-amber-500">{notice}</p>}
        <p className="text-[11px] leading-relaxed text-cream-faint">
          {t('settings.customProvidersNote')}
        </p>
      </div>
    </section>
  )
}
