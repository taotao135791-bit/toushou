const { execFileSync } = require('node:child_process')
const { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const path = require('node:path')

const project = path.join(__dirname, 'chrome-bridge-host')

function buildChromeBridgeHost(destination) {
  const build = mkdtempSync(path.join(tmpdir(), 'toushou-chrome-host-'))
  try {
    execFileSync('dotnet', ['build', 'ChromeBridgeHost.csproj', '-c', 'Release', '-p:RestoreLockedMode=true', '-o', build], {
      cwd: project,
      stdio: 'inherit'
    })
    const executable = path.join(build, 'host.exe')
    const header = readFileSync(executable).subarray(0, 2)
    if (header.toString('ascii') !== 'MZ') throw new Error('The native browser host is not a Windows executable')
    mkdirSync(destination, { recursive: true })
    copyFileSync(executable, path.join(destination, 'host.exe'))
  } finally {
    rmSync(build, { recursive: true, force: true })
  }
}

function packChromeBridgeHost(context) {
  if (context.electronPlatformName !== 'win32') return
  buildChromeBridgeHost(path.join(context.appOutDir, 'resources', 'chrome-bridge-native-host'))
}

if (require.main === module) {
  buildChromeBridgeHost(path.resolve(process.argv[2] || path.join(__dirname, '..', 'resources', 'chrome-bridge-native-host')))
}
module.exports = { packChromeBridgeHost }
