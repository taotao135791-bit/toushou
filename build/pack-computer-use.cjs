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
    const tar = process.platform === 'win32' ? 'tar.exe' : 'tar'
    execFileSync(tar, ['-xf', archive, '-C', staging, ...asset.files], { stdio: 'inherit', windowsHide: true })
    for (const name of asset.files) {
      const entry = fs.lstatSync(path.join(staging, name))
      if (!entry.isFile() || !entry.size) throw new Error('Invalid Cua Driver archive entry ' + name)
    }

    fs.mkdirSync(destination, { recursive: true })
    for (const name of asset.files) {
      const target = path.join(destination, name)
      fs.copyFileSync(path.join(staging, name), target)
      if (process.platform !== 'win32') fs.chmodSync(target, 0o755)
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
