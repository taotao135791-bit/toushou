import { McpOAuthConnectionManager, type McpOAuthConnectionSnapshot, type McpOAuthOptions, type VerifiedMcpOAuthAuthorization } from '../mcp/McpOAuthConnectionManager'
import { AppsFlyerMcpClient } from './AppsFlyerMcpClient'
import { APPSFLYER_MCP_ENDPOINT } from './constants'

export type AppsFlyerConnectionSnapshot = McpOAuthConnectionSnapshot
export type VerifiedAppsFlyerDatasetAuthorization = VerifiedMcpOAuthAuthorization

export class AppsFlyerConnectionManager extends McpOAuthConnectionManager {
  constructor(options: Omit<McpOAuthOptions, 'probe'> & Partial<Pick<McpOAuthOptions, 'probe'>> = {}) {
    super({
      definition: { id: 'appsflyer', kind: 'oauth', label: 'AppsFlyer', description: '连接 AppsFlyer 官方 MCP，读取已有聚合数据。', capabilities: ['mcp'] },
      origin: 'https://mcp.appsflyer.com',
      resource: APPSFLYER_MCP_ENDPOINT,
      scopes: 'user',
      verifyTools: tools => tools.length === 2 && ['get_apps', 'analytics_fetch_aggregated_data'].every(name =>
        tools.filter(tool => tool.name === name && !!tool.inputSchema && typeof tool.inputSchema === 'object' && !Array.isArray(tool.inputSchema)).length === 1)
    }, {
      ...options,
      probe: options.probe ?? (async token => {
        const client = new AppsFlyerMcpClient(token, options.fetchImpl)
        await client.initialize()
        return client.toolDescriptions()
      })
    })
  }
}
