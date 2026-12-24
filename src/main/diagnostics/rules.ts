import type { DiagnosticsCause, DiagnosticsCheck, DiagnosticsConfidence } from '../../shared/diagnostics'
import type { DiagnosticsFacts } from './collect'

const SUPPORTED_RPC_PROTOCOLS = [1, 2]

function cause(
  id: string,
  title: string,
  confidence: DiagnosticsConfidence,
  evidence: string[],
  workarounds: string[]
): DiagnosticsCause {
  return { id, title, confidence, evidence, workarounds, source: 'rule' }
}

function logLines(facts: DiagnosticsFacts, pattern: RegExp, limit = 4): string[] {
  const regex = new RegExp(pattern.source, pattern.flags.includes('i') ? pattern.flags : pattern.flags + 'i')
  return facts.logs.errorLines
    .filter(line => { regex.lastIndex = 0; return regex.test(line) })
    .slice(-limit)
    .map(line => line.length > 260 ? line.slice(0, 260) + '…' : line)
}

function versionsDiffer(left: string | null, right: string | null): boolean {
  return Boolean(left && right && left !== right)
}

export function buildChecks(facts: DiagnosticsFacts): DiagnosticsCheck[] {
  const checks: DiagnosticsCheck[] = []
  checks.push({
    id: 'app', label: '应用与系统', status: 'ok',
    detail: `投手 ${facts.app.version} · Electron ${facts.app.electron} · ${facts.app.platform} ${facts.app.osRelease} (${facts.app.arch})`
  })
  checks.push({
    id: 'omp', label: 'OMP 运行时',
    status: !facts.omp.available ? 'error' : facts.omp.capabilitiesAvailable ? 'ok' : 'warn',
    detail: !facts.omp.available
      ? '未找到 omp / pi 可执行文件'
      : `命令 ${facts.omp.command}${facts.omp.version ? ' · ' + facts.omp.version : ''}${facts.omp.protocol !== null ? ' · RPC v' + facts.omp.protocol : ''}`
  })
  const advertised = facts.omp.protocolVersions
  checks.push({
    id: 'omp-protocol', label: 'OMP 协议兼容性',
    status: !facts.omp.available ? 'info' : advertised.length === 0 ? 'info' : advertised.some(v => SUPPORTED_RPC_PROTOCOLS.includes(v)) ? 'ok' : 'error',
    detail: advertised.length ? `运行时声明支持 v${advertised.join(', v')}，本应用支持 v${SUPPORTED_RPC_PROTOCOLS.join(', v')}` : '运行时尚未报告协议版本'
  })
  const disabledMcp = facts.mcp.servers.filter(server => !server.enabled)
  checks.push({
    id: 'mcp', label: 'MCP 连接', status: disabledMcp.length ? 'warn' : 'ok',
    detail: `共 ${facts.mcp.servers.length} 个${disabledMcp.length ? '，已禁用：' + disabledMcp.map(server => server.name).join('、') : ''}`
  })
  const bridge = facts.bridge
  checks.push({
    id: 'bridge', label: '浏览器桥接',
    status: !bridge.supported ? 'info' : !bridge.enabled ? 'warn' : bridge.browsersKnown === false ? 'info' : bridge.connected ? 'ok' : 'warn',
    detail: !bridge.supported
      ? `${bridge.platformLabel} 平台桥接未接入`
      : !bridge.enabled
        ? '桥接开关已关闭'
        : bridge.browsersKnown === false
          ? '已开启（当前未获取到运行中浏览器连接信息）'
          : bridge.connected
            ? `已连接：${bridge.browsers.map(info => `${info.browser}${info.version ? ' ' + info.version : ''}`).join('、')}`
            : '已开启但当前没有浏览器连接'
  })
  const bridgeVersionIssues: string[] = []
  if (versionsDiffer(bridge.stagedExtensionVersion, bridge.bundledExtensionVersion)) {
    bridgeVersionIssues.push(`Chromium 扩展副本 ${bridge.stagedExtensionVersion}，随应用版本 ${bridge.bundledExtensionVersion}`)
  }
  if (versionsDiffer(bridge.stagedFirefoxVersion, bridge.bundledFirefoxVersion)) {
    bridgeVersionIssues.push(`Firefox 扩展副本 ${bridge.stagedFirefoxVersion}，随应用版本 ${bridge.bundledFirefoxVersion}`)
  }
  for (const info of bridge.browsers) {
    const bundled = info.browser === 'firefox' ? bridge.bundledFirefoxVersion : bridge.bundledExtensionVersion
    if (versionsDiffer(info.version, bundled)) bridgeVersionIssues.push(`${info.browser} 里运行的扩展 ${info.version}，随应用版本 ${bundled}`)
  }
  checks.push({
    id: 'bridge-extension', label: '桥接扩展版本', status: !bridge.supported ? 'info' : bridgeVersionIssues.length ? 'warn' : 'ok',
    detail: !bridge.supported
      ? `${bridge.platformLabel} 平台桥接未接入`
      : bridgeVersionIssues.length
        ? bridgeVersionIssues.join('；')
        : `随应用扩展 ${bridge.bundledExtensionVersion ?? '未知'}${bridge.stagedExtensionVersion ? ' · 本机副本 ' + bridge.stagedExtensionVersion : ''}`
  })
  checks.push({
    id: 'bridge-host', label: '桥接原生主机',
    status: !bridge.supported ? 'info' : (!bridge.hostExists || !bridge.hostRegistered) ? 'error' : 'ok',
    detail: !bridge.supported
      ? `${bridge.platformLabel} 平台桥接未接入`
      : !bridge.hostExists ? '宿主程序文件缺失' : bridge.hostRegistered ? '已注册' : '尚未注册到浏览器'
  })
  checks.push({
    id: 'packages', label: '内置工具包', status: facts.packages.userRemoved.length ? 'warn' : 'ok',
    detail: facts.packages.userRemoved.length
      ? `用户移除了：${facts.packages.userRemoved.join('、')}`
      : `已记录 ${facts.packages.tracked} 个`
  })
  const proxyFlags = [facts.env.httpProxy && 'HTTP_PROXY', facts.env.httpsProxy && 'HTTPS_PROXY', facts.env.allProxy && 'ALL_PROXY'].filter(Boolean)
  checks.push({
    id: 'proxy', label: '代理环境变量', status: 'info',
    detail: proxyFlags.length ? `已设置：${proxyFlags.join('、')}` : '未设置代理环境变量（使用系统代理）'
  })
  checks.push({
    id: 'logs', label: '最近错误日志', status: facts.logs.errorLines.length ? 'warn' : 'ok',
    detail: `最近日志 ${Math.round(facts.logs.tailBytes / 1024)} KB，近 24 小时错误/警告 ${facts.logs.errorLines.length} 条`
  })
  return checks
}

export function evaluateRules(facts: DiagnosticsFacts): DiagnosticsCause[] {
  const results: DiagnosticsCause[] = []
  const bridge = facts.bridge

  if (bridge.supported && !bridge.enabled) {
    results.push(cause('TB-01', '浏览器桥接处于关闭状态', 'high',
      ['设置中的浏览器桥接开关为关闭'],
      ['打开 设置 → 浏览器桥接 的开关；关闭状态下所有桥接工具都会被拒绝。']))
  }

  if (bridge.enabled && bridge.supported && bridge.browsersKnown !== false && !bridge.connected) {
    results.push(cause('TB-02', '浏览器桥接已开启，但没有浏览器连接', 'medium',
      ['已连接浏览器数量：0', ...(bridge.hostExists ? [] : ['宿主程序文件缺失'])],
      ['确认要使用的浏览器正在运行，并且已加载投手桥接扩展；',
        '到 设置 → 浏览器桥接 点击「检测状态」；',
        '仍无响应时在浏览器扩展管理页刷新扩展（Chrome: chrome://extensions，Opera: opera://extensions）。']))
  }

  if (versionsDiffer(bridge.stagedExtensionVersion, bridge.bundledExtensionVersion) || versionsDiffer(bridge.stagedFirefoxVersion, bridge.bundledFirefoxVersion)) {
    const evidence: string[] = []
    if (versionsDiffer(bridge.stagedExtensionVersion, bridge.bundledExtensionVersion)) evidence.push(`本机 Chromium 扩展副本 ${bridge.stagedExtensionVersion}，随应用版本 ${bridge.bundledExtensionVersion}`)
    if (versionsDiffer(bridge.stagedFirefoxVersion, bridge.bundledFirefoxVersion)) evidence.push(`本机 Firefox 扩展副本 ${bridge.stagedFirefoxVersion}，随应用版本 ${bridge.bundledFirefoxVersion}`)
    results.push(cause('TB-03', '本机桥接扩展副本版本过旧', 'high', evidence,
      ['到 设置 → 浏览器桥接 点一次「刷新扩展文件」；',
        '再到浏览器扩展管理页给「投手 Chrome 桥」点刷新 ↻，让浏览器重新读取新文件。']))
  }

  const staleBrowsers = bridge.browsers.flatMap(info => {
    const bundled = info.browser === 'firefox' ? bridge.bundledFirefoxVersion : bridge.bundledExtensionVersion
    return versionsDiffer(info.version, bundled) ? [{ browser: info.browser, version: info.version, bundled }] : []
  })
  if (staleBrowsers.length) {
    const names = staleBrowsers.map(item => item.browser).join('、')
    results.push(cause('TB-04', '浏览器中运行的桥接扩展版本过旧', 'high',
      staleBrowsers.map(item => `${item.browser} 当前加载 ${item.version}，随应用版本 ${item.bundled}`),
      [`在 ${names} 的扩展管理页刷新「投手 Chrome 桥」（点击扩展卡片上的 ↻）；`,
        '刷新后扩展会自动重连，不需要重装应用。']))
  }
  if (bridge.browsers.some(info => info.browser === 'unknown')) {
    results.push(cause('TB-16', '有桥接连接无法识别浏览器类型', 'medium',
      ['桥接列表里出现 unknown，通常是旧版扩展没有上报浏览器标识'],
      ['在对应浏览器扩展管理页刷新扩展；仍不行时重新加载扩展。']))
  }

  if (bridge.supported && (!bridge.hostExists || !bridge.hostRegistered)) {
    results.push(cause('TB-05', '桥接原生主机缺失或未注册', 'high',
      [bridge.hostExists ? '宿主程序存在' : '宿主程序文件缺失', bridge.hostRegistered ? '已注册' : '浏览器尚未注册原生主机'],
      ['到 设置 → 浏览器桥接 点「刷新扩展文件」重新复制并注册主机；',
        '若仍失败，重新安装当前版本的投手。']))
  }

  if (!facts.omp.available) {
    results.push(cause('TB-06', '没有找到 OMP / Pi 运行时', 'high',
      ['detectCli 未找到 omp 或 pi 可执行文件'],
      ['在 设置 → Oh My Pi 里重新安装或修复运行时，然后重启投手。']))
  }

  const advertised = facts.omp.protocolVersions
  if (facts.omp.available && advertised.length > 0 && !advertised.some(v => SUPPORTED_RPC_PROTOCOLS.includes(v))) {
    results.push(cause('TB-07', 'OMP 运行时协议版本与本应用不兼容', 'high',
      [`运行时声明 RPC v${advertised.join(', v')}，本应用支持 v${SUPPORTED_RPC_PROTOCOLS.join(', v')}`],
      ['升级投手到最新版本，或在 设置 → Oh My Pi 里安装与当前应用匹配的运行时版本。']))
  }

  const contextLines = logLines(facts, /maximum context length|context length|context overflow|上下文.{0,6}(超|过长)/)
  if (contextLines.length) {
    results.push(cause('TB-08', '对话上下文超过模型上限', 'high', contextLines,
      ['新开一个对话继续任务，或先让当前对话压缩/总结上下文；',
        '很长的任务建议拆成几个对话。']))
  }

  const authLines = logLines(facts, /HTTP 401|unauthorized|session has expired|access token.{0,20}(expired|invalid)|token.{0,12}(过期|无效)|授权.{0,8}(过期|失效)|invalid api key|api key.{0,12}(无效|停用)/)
  if (authLines.length) {
    results.push(cause('TB-09', '某个连接的授权过期或无效', 'medium', authLines,
      ['到 连接 页面找到对应服务重新授权或粘贴新的 Token/API Key；',
        '授权失败时先确认网络/代理能访问该服务。']))
  }

  const quotaLines = logLines(facts, /HTTP 429|\b429\b|rate limit|quota|insufficient.{0,12}(quota|balance)|余额|额度|套餐已到期|usage limit/)
  if (quotaLines.length) {
    results.push(cause('TB-10', '模型或服务额度受限/触发限频', 'medium', quotaLines,
      ['稍后重试，或到对应模型/服务商后台检查额度与套餐状态；',
        '如果使用的是自定义模型服务，确认账号余额和并发限制。']))
  }

  const networkLines = logLines(facts, /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|fetch failed|proxy|tunnel|socket hang up|无法连接.{0,12}(API|服务|Meta)|network error|ERR_PROXY/)
  if (networkLines.length) {
    const proxyEvidence = [facts.env.httpProxy && 'HTTP_PROXY', facts.env.httpsProxy && 'HTTPS_PROXY', facts.env.allProxy && 'ALL_PROXY'].filter(Boolean)
    results.push(cause('TB-11', '网络或代理异常，请求没有到达目标服务', 'medium',
      [...networkLines, ...(proxyEvidence.length ? [`当前设置了环境变量代理：${proxyEvidence.join('、')}`] : [])],
      ['检查本机网络是否可访问对应服务；',
        '如果配置了代理（HTTP_PROXY/HTTPS_PROXY 或系统代理），确认代理正在运行且端口正确，或暂时关闭代理后重试；',
        '关闭/切换代理后重新打开投手再试。']))
  }

  const disabledMcp = facts.mcp.servers.filter(server => !server.enabled)
  if (disabledMcp.length) {
    results.push(cause('TB-12', '部分 MCP 服务被禁用', 'medium',
      [`已禁用的 MCP：${disabledMcp.map(server => server.name).join('、')}`],
      ['到 连接 页面启用对应 MCP 服务；如果是自定义服务器，检查 mcp.json 中是否被禁用。']))
  }
  const mcpLines = logLines(facts, /MCPTransportError|MCP.{0,20}(not found|connection closed|unavailable|failed)|mcp.{0,12}(连接失败|不可用|失败)/)
  if (mcpLines.length) {
    results.push(cause('TB-18', 'MCP 服务连接失败', 'medium', mcpLines,
      ['到 连接 页面重新检查对应 MCP 服务的密钥和握手状态；',
        '确认该服务地址可访问（含代理/网络设置）；必要时删除后重新添加。']))
  }

  const bridgeBindingLines = logLines(facts, /找不到本轮浏览器工具调用|call-unbound|Unknown method: tab\.(?:key|paste)|browser-action-failed|页面已变化，请重新查看/)
  if (bridgeBindingLines.length) {
    results.push(cause('TB-13', '浏览器桥接调用被拒绝或版本不匹配', 'medium', bridgeBindingLines,
      ['在浏览器扩展管理页刷新桥接扩展，然后在新的对话里重新发起操作；',
        '旧对话里残留的旧扩展调用可能持续失败，新开对话可清除状态。']))
  }

  const diskLines = logLines(facts, /ENOSPC|no space left/i)
  if (diskLines.length) {
    results.push(cause('TB-14', '磁盘空间不足', 'high', diskLines,
      ['清理系统盘/应用数据盘空间后重启投手。']))
  }

  const permissionLines = logLines(facts, /EACCES|EPERM|permission denied|access is denied|拒绝访问/i)
  if (permissionLines.length) {
    results.push(cause('TB-15', '文件或目录权限不足', 'medium', permissionLines,
      ['确认投手有权限读写工作目录与应用数据目录；',
        'Windows 上如被杀毒软件/安全软件拦截，请放行投手后重试；',
        '如果项目位于受保护目录，换一个普通目录再试或重新选择文件夹。']))
  }

  return results
}
