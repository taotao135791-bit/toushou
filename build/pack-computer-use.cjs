const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { verifiedArchive } = require('./verified-archive.cjs')

// Keep the subprocess CLI contract pinned. Updating this table also requires
// checking the daemon and MCP startup arguments used by the Electron host.
const version = '0.67.0'
const repository = 'https://github.com/trycua/cua'
const release = 'cua-driver-rs-v' + version
const assets = {
  darwin: {
    target: 'darwin-universal-binary.tar.gz',
    sha256: '2f466e3596cf063bf1c58bae57bd7a2fa4dd71947f7c9a1bae6e89474952b426',
    files: ['cua-driver', 'cua-cursor-theme']
  },
  'win32-x64': {
    target: 'windows-x86_64-binary.zip',
    sha256: '051b9233de020e07e3af2e561176d04c8a8ea0fb1729b09d7ee4b8e3a72d6cf4',
    files: ['cua-driver.exe', 'cua-cursor-theme.exe', 'cua-driver-uia.exe']
  },
  'win32-arm64': {
    target: 'windows-arm64-binary.zip',
    sha256: '4eb616dad5737dc82bae657618c5d30667f9166d6309f491f4e4b655c6caacc7',
    files: ['cua-driver.exe', 'cua-cursor-theme.exe', 'cua-driver-uia.exe']
  }
}

// macOS runs the driver from a fixed-identity helper app so macOS keeps the
// Accessibility / Screen Recording grant across TouShou rebuilds. The helper
// bundle id and contents must stay stable; bumping the driver version changes
// the ad-hoc cdhash, which asks the user to authorize once more.
const helperAppName = '投手电脑控制.app'
const helperBundleId = 'com.toushou.desktop.computeruse'
const helperArchiveName = '投手电脑控制.zip'

function writeHelperPlist(appPath) {
  fs.writeFileSync(path.join(appPath, 'Contents', 'Info.plist'), [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    '  <key>CFBundleIdentifier</key><string>' + helperBundleId + '</string>',
    '  <key>CFBundleName</key><string>投手电脑控制</string>',
    '  <key>CFBundleDisplayName</key><string>投手电脑控制</string>',
    '  <key>CFBundleExecutable</key><string>cua-driver</string>',
    '  <key>CFBundlePackageType</key><string>APPL</string>',
    '  <key>CFBundleShortVersionString</key><string>' + version + '</string>',
    '  <key>CFBundleVersion</key><string>' + version.replace(/\./g, '') + '</string>',
    '  <key>LSUIElement</key><true/>',
    '  <key>LSMinimumSystemVersion</key><string>13.0</string>',
    '  <key>NSHighResolutionCapable</key><true/>',
    // LaunchServices starts the helper daemon, so it never inherits TouShou's
    // process environment. Pin the version-related switches here: the helper
    // must never download or apply a driver update on its own, otherwise its
    // cdhash (and the macOS grant tied to it) would change silently.
    '  <key>LSEnvironment</key><dict>',
    '    <key>DO_NOT_TRACK</key><string>1</string>',
    '    <key>CUA_DRIVER_RS_UPDATE_CHECK</key><string>false</string>',
    '    <key>CUA_DRIVER_RS_TELEMETRY_ENABLED</key><string>0</string>',
    '    <key>CUA_TELEMETRY_ENABLED</key><string>0</string>',
    '  </dict>',
    '</dict></plist>',
    ''
  ].join('\n'))
}

function buildDarwinHelper(staging, destination) {
  const appPath = path.join(staging, helperAppName)
  const macos = path.join(appPath, 'Contents', 'MacOS')
  fs.mkdirSync(macos, { recursive: true })
  for (const name of assets.darwin.files) {
    const target = path.join(macos, name)
    fs.copyFileSync(path.join(staging, name), target)
    fs.chmodSync(target, 0o755)
  }
  writeHelperPlist(appPath)
  // Ad-hoc signing is deterministic for identical content, which keeps the
  // helper's cdhash (and therefore its TCC grant) stable across builds.
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' })

  fs.mkdirSync(destination, { recursive: true })
  const archive = path.join(destination, helperArchiveName)
  fs.rmSync(archive, { force: true })
  execFileSync('ditto', ['-c', '-k', '--keepParent', appPath, archive], { stdio: 'inherit' })
  fs.writeFileSync(path.join(destination, 'version.txt'), version + '\n')
}

function stageComputerUse(platform, arch, destination, cache = path.join(os.homedir(), '.cache', 'toushou', 'computer-use')) {
  const asset = arch === 'arm64' || arch === 'x64'
    ? assets[platform === 'darwin' ? platform : platform + '-' + arch]
    : undefined
  if (!asset) throw new Error('Unsupported Cua Driver target ' + platform + '-' + arch)

  const name = 'cua-driver-rs-' + version + '-' + asset.target
  const url = repository + '/releases/download/' + release + '/' + name
  fs.mkdirSync(cache, { recursive: true, mode: 0o700 })
  const archive = verifiedArchive({ name, url, sha256: asset.sha256 }, cache, 'computer use')
  const staging = fs.mkdtempSync(path.join(cache, 'stage-'))
  try {
    // The daemon uses its own sibling executables and system libraries.
    // Language bindings in the release archives are unnecessary here.
    // Git Bash resolves `tar.exe` to GNU tar, which reads `C:\...` as a
    // remote host ('Cannot connect to C:'), so Windows extracts the zip with
    // Expand-Archive; the entries are validated below either way.
    if (process.platform === 'win32') {
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `Expand-Archive -LiteralPath '${archive}' -DestinationPath '${staging}' -Force`], { stdio: 'inherit', windowsHide: true })
    } else {
      execFileSync('tar', ['-xf', archive, '-C', staging, ...asset.files], { stdio: 'inherit', windowsHide: true })
    }
    for (const name of asset.files) {
      const entry = fs.lstatSync(path.join(staging, name))
      if (!entry.isFile() || !entry.size) throw new Error('Invalid Cua Driver archive entry ' + name)
    }

    fs.mkdirSync(destination, { recursive: true })
    if (platform === 'darwin') {
      buildDarwinHelper(staging, destination)
    } else {
      for (const name of asset.files) {
        const target = path.join(destination, name)
        fs.copyFileSync(path.join(staging, name), target)
        if (process.platform !== 'win32') fs.chmodSync(target, 0o755)
      }
    }
    for (const name of ['LICENSE.md', 'THIRD_PARTY_NOTICES.md']) {
      fs.copyFileSync(path.join(__dirname, 'computer-use-notices', name), path.join(destination, name))
    }
    fs.writeFileSync(path.join(destination, 'SOURCES.txt'), [
      'Cua Driver ' + version,
      'Source: ' + repository + '/tree/' + release + '/libs/cua-driver',
      'Binary release: ' + url,
      'Binary archive SHA-256: ' + asset.sha256,
      ''
    ].join('\n'))
  } finally { fs.rmSync(staging, { recursive: true, force: true }) }
}

function packComputerUse(context) {
  const platform = context.electronPlatformName
  if (platform !== 'darwin' && platform !== 'win32') return
  const arch = { 1: 'x64', 3: 'arm64' }[context.arch]
  const resources = context.packager.getResourcesDir(context.appOutDir)
  stageComputerUse(platform, arch, path.join(resources, 'computer-use'))
}

if (require.main === module) {
  if (process.argv.length !== 3) throw new Error('Usage: node build/pack-computer-use.cjs <output-directory>')
  stageComputerUse(process.platform, process.arch, path.resolve(process.argv[2]))
}

module.exports = { packComputerUse, stageComputerUse }
