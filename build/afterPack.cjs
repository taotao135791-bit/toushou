const { execFileSync } = require('node:child_process')
const path = require('node:path')
const { packMediaTools } = require('./pack-media-tools.cjs')
const { packComputerUse } = require('./pack-computer-use.cjs')
const { packChromeBridgeHost } = require('./pack-chrome-bridge.cjs')

exports.default = async function afterPack(context) {
  packMediaTools(context)
  packComputerUse(context)
  packChromeBridgeHost(context)
  if (context.electronPlatformName !== 'darwin') return
  const product = context.packager.appInfo.productFilename
  const appPath = path.join(context.appOutDir, `${product}.app`)

  // Keep the declared Mach-O entry so macOS attributes Accessibility and
  // Screen Recording to the app that owns the embedded driver.
  const { flipFuses, FuseVersion, FuseV1Options } = await import('@electron/fuses')
  await flipFuses(appPath, {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false
  })

  // Ensure a valid bundle even when electron-builder has no signing identity.
  // With a configured identity, electron-builder signs after this hook.
  // Project folders copied from Finder/iCloud/Desktop can carry resource-fork
  // or FinderInfo xattrs; codesign refuses those ("resource fork, Finder
  // information, or similar detritus not allowed"), so strip them first. This
  // is a no-op in clean CI workspaces.
  execFileSync('xattr', ['-cr', appPath], { stdio: 'inherit' })
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' })
}
