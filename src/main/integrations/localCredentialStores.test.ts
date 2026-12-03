import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { AdsCopyModelStore } from './adscopy/AdsCopyModelStore'
import { AppsFlyerConnectionManager } from './appsflyer/AppsFlyerConnectionManager'
import { FeishuCredentialStore } from './feishu/FeishuCredentialStore'
import { TikTokCredentialStore } from './tiktok/TikTokCredentialStore'

const electron = vi.hoisted(() => {
  const fail = () => { throw new Error('macOS local storage must not use native safeStorage') }
  return {
    app: { getPath: vi.fn<(key: string) => string>() },
    safeStorage: { isEncryptionAvailable: vi.fn(fail), encryptString: vi.fn(fail), decryptString: vi.fn(fail) }
  }
})
vi.mock('electron', () => electron)

it.skipIf(process.platform === 'win32')('retains macOS connector and model credentials across instances without reading legacy Keychain envelopes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'toushou-local-stores-'))
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' })
  electron.app.getPath.mockReturnValue(root)
  const legacy = ['feishu-credentials.bin', 'tiktok-ads-credentials.bin', 'appsflyer-credentials.bin', 'ads-copy-models.bin']
    .map(name => path.join(root, name))
  const oldEnvelope = 'synthetic Keychain envelope'
  const makeAppsFlyer = () => new AppsFlyerConnectionManager({
    probe: async () => ['get_apps', 'analytics_fetch_aggregated_data'].map(name => ({ name, inputSchema: { type: 'object' } }))
  })
  try {
    await Promise.all(legacy.map(file => writeFile(file, oldEnvelope)))
    const feishu = new FeishuCredentialStore()
    const tiktok = new TikTokCredentialStore()
    const appsflyerStore = new TikTokCredentialStore({ filePath: legacy[2] })
    const adscopy = new AdsCopyModelStore()
    const newAppsFlyer = makeAppsFlyer()
    await newAppsFlyer.initialize()
    expect(newAppsFlyer.getSnapshot().status).toBe('disconnected')
    await expect(feishu.load()).resolves.toBeNull()
    await expect(tiktok.load()).resolves.toBeNull()
    await expect(adscopy.load()).resolves.toMatchObject({ providers: [] })

    const feishuSettings = { appId: 'cli_fixture', appSecret: 'synthetic-app-secret', brand: 'feishu' as const }
    const tiktokGrant = { clientId: 'tiktok-fixture', accessToken: 'synthetic-tiktok-token' }
    const provider = { name: 'Fixture', baseUrl: 'https://models.example.com', protocol: 'openai' as const, model: 'fixture', apiKey: 'synthetic-model-key' }
    await Promise.all([
      feishu.save(feishuSettings),
      tiktok.save(tiktokGrant),
      appsflyerStore.save({ clientId: 'appsflyer-fixture', accessToken: 'synthetic-appsflyer-token', expiresAt: Date.now() + 3_600_000 }),
      adscopy.upsert(provider)
    ])

    await expect(new FeishuCredentialStore().load()).resolves.toMatchObject(feishuSettings)
    await expect(new TikTokCredentialStore().load()).resolves.toMatchObject(tiktokGrant)
    await expect(new AdsCopyModelStore().load()).resolves.toMatchObject({ providers: [provider] })
    const reopenedAppsFlyer = makeAppsFlyer()
    await reopenedAppsFlyer.initialize()
    expect(reopenedAppsFlyer.getSnapshot().status).toBe('connected')
    await expect(reopenedAppsFlyer.disconnect()).resolves.toMatchObject({ status: 'disconnected' })
    await expect(appsflyerStore.load()).resolves.toBeNull()

    expect(await Promise.all(legacy.map(file => readFile(file, 'utf8')))).toEqual(legacy.map(() => oldEnvelope))
    for (const method of Object.values(electron.safeStorage)) expect(method).not.toHaveBeenCalled()
  } finally {
    Object.defineProperty(process, 'platform', platform)
    await rm(root, { recursive: true, force: true })
  }
})
