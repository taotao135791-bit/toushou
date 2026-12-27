import type { McpConnectionInfo } from '@shared/connections'
import { describe, expect, it } from 'vitest'
import { displayMcpConnection } from './mcpConnectionDisplay'

const t = (key: string) => key
const entry = (endpointMasked: string, fields: Partial<McpConnectionInfo> = {}): McpConnectionInfo => ({
  endpointMasked, name: 'my-alias', transport: 'http', enabled: true, managed: false, ...fields
})

describe('MCP connection display', () => {
  it.each([
    ['http://127.0.0.1:3845/mcp', 'figma', 'Figma'],
    ['https://mcp.figma.com/mcp/', 'figma', 'Figma'],
    ['https://business-api.tiktok.com/open_mcp/tt-ads-mcp-layer', 'tiktok', 'TikTok Ads'],
    ['https://business-api.tiktok.com/open_mcp/tt-ads-mcp-flat', 'tiktok', 'TikTok Ads'],
    ['https://mcp.appsflyer.com/auth/mcp', 'appsflyer', 'AppsFlyer'],
    ['https://meta-ads.mcp.pipeboard.co/', 'facebook', 'Meta Ads']
  ])('preserves manual aliases and identifies the brand for %s', (endpoint, brand, label) => {
    const manual = entry(endpoint)
    expect(displayMcpConnection(manual, t)).toEqual({ brand, label })
    expect(manual.name).toBe('my-alias')
  })

  it('keeps aliases with different addresses, paths or transports generic', () => {
    for (const manual of [
      entry('https://custom.invalid/mcp', { name: 'figma' }),
      entry('https://mcp.figma.com.invalid/mcp', { name: 'figma' }),
      entry('https://mcp.figma.com/other', { name: 'figma' }),
      entry('http://127.0.0.1:3844/mcp', { name: 'figma' }),
      entry('http://127.0.0.1:3845/mcp', { name: 'figma', transport: 'stdio' })
    ]) {
      expect(displayMcpConnection(manual, t)).toEqual({ brand: undefined, label: 'figma' })
    }
  })

  it('still recognizes managed bridges, the owned Jianying preset and the exact SocialPeta entry', () => {
    expect(displayMcpConnection(entry('http://127.0.0.1:53000/mcp', { managed: true, name: 'appsflyer' }), t).brand).toBe('appsflyer')
    expect(displayMcpConnection(entry('npx synthetic-command', { managed: true, name: 'jianying', preset: 'jianying', transport: 'stdio' }), t).brand).toBe('jianying')
    expect(displayMcpConnection(entry('https://mcp.socialpeta.com/mcp/', { name: 'socialpeta_mcp' }), t).brand).toBe('socialpeta')
    expect(displayMcpConnection(entry('https://mcp.socialpeta.com/mcp/', { name: 'custom-social' }), t).brand).toBeUndefined()
    expect(displayMcpConnection(entry('https://mcp.adzviser.com/api/http', { name: 'adzviser_mcp' }), t)).toEqual({ brand: 'adzviser', label: 'connections.adzviser' })
    expect(displayMcpConnection(entry('https://mcp.adzviser.com/api/http', { name: 'custom-adz' }), t).label).toBe('custom-adz')
  })
})
