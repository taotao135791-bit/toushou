// 本地预览：注册投手 Chrome 桥的原生消息主机（Chromium 家族 + Firefox）。
// 先用 node build/pack-chrome-bridge.cjs 本地编译，再运行安装脚本。
// 撤销：node scripts/uninstall-chrome-bridge.cjs
//
// 与主进程 installChromeBridgeHost() 写入同一份清单路径和注册表项；
// 这是本机一次性操作，不进任何用户数据。
const { execFileSync } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const root = path.resolve(__dirname, '..')
const extensionDir = path.join(root, 'resources', 'chrome-bridge-extension')
const hostPath = path.join(root, 'resources', 'chrome-bridge-native-host', 'host.exe')
const userDataDir = path.join(process.env.APPDATA || '', 'toushou', 'chrome-bridge')
const chromiumManifestPath = path.join(userDataDir, 'native-host-manifest.json')
const firefoxManifestPath = path.join(userDataDir, 'firefox-native-host-manifest.json')
const HOST_NAME = 'com.toushou.chrome_bridge'
const FIREFOX_ADDON_ID = 'toushou-bridge@toushou.local'

const manifest = JSON.parse(fs.readFileSync(path.join(extensionDir, 'manifest.json'), 'utf8'))
if (!manifest.key) {
  console.error('扩展 manifest 缺少固定 key，无法推导扩展 ID')
  process.exit(1)
}
const digest = crypto.createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest()
const extensionId = [...digest.subarray(0, 16)]
  .flatMap(byte => [byte >> 4, byte & 0xf])
  .map(nibble => String.fromCharCode(97 + nibble))
  .join('')

if (!fs.existsSync(hostPath)) {
  console.error('请先运行 node build/pack-chrome-bridge.cjs。缺少原生消息主机：', hostPath)
  process.exit(1)
}
fs.mkdirSync(userDataDir, { recursive: true })
fs.writeFileSync(chromiumManifestPath, JSON.stringify({
  name: HOST_NAME,
  description: '投手 Chrome 桥原生消息主机',
  path: hostPath,
  type: 'stdio',
  allowed_origins: [`chrome-extension://${extensionId}/`]
}, null, 2) + '\n')
fs.writeFileSync(firefoxManifestPath, JSON.stringify({
  name: HOST_NAME,
  description: '投手 Chrome 桥原生消息主机（Firefox）',
  path: hostPath,
  type: 'stdio',
  allowed_extensions: [FIREFOX_ADDON_ID]
}, null, 2) + '\n')

const chromiumKeys = [
  'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\' + HOST_NAME,
  'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\' + HOST_NAME,
  'HKCU\\Software\\Opera Software\\NativeMessagingHosts\\' + HOST_NAME,
  'HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\' + HOST_NAME,
  'HKCU\\Software\\Vivaldi\\NativeMessagingHosts\\' + HOST_NAME
]
for (const key of chromiumKeys) {
  execFileSync('reg', ['add', key, '/ve', '/t', 'REG_SZ', '/d', chromiumManifestPath, '/f'])
  console.log('[install]', key)
}
const firefoxKey = 'HKCU\\Software\\Mozilla\\NativeMessagingHosts\\' + HOST_NAME
execFileSync('reg', ['add', firefoxKey, '/ve', '/t', 'REG_SZ', '/d', firefoxManifestPath, '/f'])
console.log('[install]', firefoxKey)
console.log('[install] 扩展 ID:', extensionId)
console.log('[install] Chromium 扩展目录:', extensionDir)
console.log('[install] Firefox 扩展目录:', path.join(root, 'resources', 'chrome-bridge-firefox-extension'))
