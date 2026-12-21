import type { McpConnectionInfo } from '@shared/connections'
import { isMcpMentionName } from '@shared/mcpMentions'
import type { I18nKey } from '../i18n'

export const SOCIALPETA_MCP_PRESET = {
  name: 'socialpeta_mcp',
  url: 'https://mcp.socialpeta.com/mcp/',
  tokenPage: 'https://socialpeta.com/modules/global/user/ai-token'
} as const

export function isSocialpeta(entry: McpConnectionInfo): boolean {
  return entry.name === SOCIALPETA_MCP_PRESET.name && entry.transport === 'http'
    && entry.endpointMasked.replace(/\/$/, '') === SOCIALPETA_MCP_PRESET.url.slice(0, -1)
}

/** Adzviser API keys only authorize reporting; writes require OAuth and are not wired here. */
export const ADZVISER_MCP_PRESET = {
  name: 'adzviser_mcp',
  url: 'https://mcp.adzviser.com/api/http',
  keyPage: 'https://adzviser.com/set-up'
} as const

export function isAdzviser(entry: McpConnectionInfo): boolean {
  return entry.name === ADZVISER_MCP_PRESET.name && entry.transport === 'http'
    && entry.endpointMasked.replace(/\/$/, '') === ADZVISER_MCP_PRESET.url
}

const managedBrands = {
  'meta-ads': { brand: 'facebook', label: 'Meta Ads' },
  'tiktok-ads': { brand: 'tiktok', label: 'TikTok Ads' },
  appsflyer: { brand: 'appsflyer', label: 'AppsFlyer' },
  figma: { brand: 'figma', label: 'Figma' }
} as const

const officialHttpBrands = new Map<string, (typeof managedBrands)[keyof typeof managedBrands]>([
  ['http://127.0.0.1:3845/mcp', managedBrands.figma],
  ['https://mcp.figma.com/mcp', managedBrands.figma],
  ['https://business-api.tiktok.com/open_mcp/tt-ads-mcp-layer', managedBrands['tiktok-ads']],
  ['https://business-api.tiktok.com/open_mcp/tt-ads-mcp-flat', managedBrands['tiktok-ads']],
  ['https://mcp.appsflyer.com/auth/mcp', managedBrands.appsflyer],
  ['https://meta-ads.mcp.pipeboard.co', managedBrands['meta-ads']]
])

export function displayMcpConnection(entry: McpConnectionInfo, t: (key: I18nKey) => string) {
  if (isSocialpeta(entry)) return { brand: 'socialpeta' as const, label: t('connections.socialpeta') }
  if (isAdzviser(entry)) return { brand: 'adzviser' as const, label: t('connections.adzviser') }
  if (entry.managed) {
    if (entry.preset === 'jianying') return { brand: 'jianying' as const, label: t('connections.jianying') }
    const match = Object.hasOwn(managedBrands, entry.name) && managedBrands[entry.name as keyof typeof managedBrands]
    if (match) return match
  }
  // Main strips URL credentials, query parameters and fragments before exposing
  // the endpoint. A known HTTP address can identify a manually configured brand.
  const match = entry.transport === 'http' && officialHttpBrands.get(entry.endpointMasked.replace(/\/$/, ''))
  if (match) return match
  return { brand: undefined, label: entry.name }
}

export async function listInvokableMcpConnections(): Promise<McpConnectionInfo[]> {
  return (await window.electronAPI.mcpList?.() ?? [])
    .filter(({ enabled, name }) => enabled && isMcpMentionName(name))
}
