// 撤销投手 Chrome 桥的原生消息主机注册（Chromium 家族 + Firefox）。
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const HOST_NAME = 'com.toushou.chrome_bridge'
const keys = [
  'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\' + HOST_NAME,
  'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\' + HOST_NAME,
  'HKCU\\Software\\Opera Software\\NativeMessagingHosts\\' + HOST_NAME,
  'HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\' + HOST_NAME,
  'HKCU\\Software\\Vivaldi\\NativeMessagingHosts\\' + HOST_NAME,
  'HKCU\\Software\\Mozilla\\NativeMessagingHosts\\' + HOST_NAME
]
for (const key of keys) {
  try {
    execFileSync('reg', ['delete', key, '/f'], { stdio: 'ignore' })
    console.log('[uninstall] removed', key)
  } catch {
    console.log('[uninstall] not present', key)
  }
}
const userDataDir = path.join(process.env.APPDATA || '', 'toushou', 'chrome-bridge')
for (const file of ['native-host-manifest.json', 'firefox-native-host-manifest.json']) {
  try {
    fs.rmSync(path.join(userDataDir, file), { force: true })
  } catch { /* ignore */ }
}
