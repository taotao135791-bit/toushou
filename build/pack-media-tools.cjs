const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const version = '9.1'
const ffmpegSource = {
  name: 'ffmpeg-' + version + '.tar.xz',
  url: 'https://ffmpeg.org/releases/ffmpeg-' + version + '.tar.xz',
  sha256: '1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433'
}
const windowsBuild = {
  name: 'ffmpeg-' + version + '-essentials_build.zip',
  url: 'https://github.com/GyanD/codexffmpeg/releases/download/' + version + '/ffmpeg-' + version + '-essentials_build.zip',
  sha256: 'b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd'
}
const names = ['ffmpeg', 'ffprobe']
// Bump when changing configure flags or builder inputs. All downloads are
// checked again on reuse, and the compiled cache is per-platform and arch.
const recipe = 'native-2'

function checksum(filename) {
  const hash = createHash('sha256')
  const handle = fs.openSync(filename, 'r')
  try {
    const buffer = Buffer.allocUnsafe(512 * 1024)
    let read
    while ((read = fs.readSync(handle, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, read))
  } finally { fs.closeSync(handle) }
  return hash.digest('hex')
}

function verifiedArchive(input, cache) {
  const target = path.join(cache, input.name)
  if (fs.existsSync(target) && checksum(target) === input.sha256) return target
  const temp = fs.mkdtempSync(path.join(cache, 'download-'))
  try {
    const staged = path.join(temp, input.name)
    console.log('Downloading media tools dependency ' + input.name)
    const curl = process.platform === 'win32' ? 'curl.exe' : 'curl'
    execFileSync(curl, ['--disable', '--fail', '--silent', '--show-error', '--location', '--retry', '2',
      '--proto', '=https', '--proto-redir', '=https', '--connect-timeout', '20',
      '--max-time', '300', '--output', staged, input.url], { stdio: 'inherit', windowsHide: true })
    if (checksum(staged) !== input.sha256) throw new Error('Media tools SHA-256 mismatch for ' + input.name)
    fs.renameSync(staged, target)
    return target
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
}

function runLogged(executable, args, cwd, log) {
  const handle = fs.openSync(log, 'a', 0o600)
  try {
    execFileSync(executable, args, { cwd, stdio: ['ignore', handle, handle], windowsHide: true })
  } catch (error) {
    console.error(fs.readFileSync(log, 'utf8').split('\n').slice(-40).join('\n'))
    throw error
  } finally { fs.closeSync(handle) }
}

function buildForMac(staging, source, arch) {
  if (process.platform !== 'darwin') throw new Error('Build the macOS media tools on macOS with Xcode Command Line Tools.')
  const log = path.join(staging, 'compile.log')
  const build = path.join(staging, 'build')
  fs.mkdirSync(build)
  runLogged('tar', ['-xf', source], staging, log)
  const sourceDirectory = path.join(staging, 'ffmpeg-' + version)
  const cc = '/usr/bin/clang'
  const flags = '-arch ' + (arch === 'x64' ? 'x86_64' : 'arm64') + ' -mmacosx-version-min=11.0'
  console.log('Compiling native FFmpeg and FFprobe for macOS ' + arch)
  runLogged('/bin/sh', [path.join(sourceDirectory, 'configure'),
    '--arch=' + (arch === 'x64' ? 'x86_64' : 'aarch64'), '--target-os=darwin', '--cc=' + cc, '--host-cc=' + cc,
    '--extra-cflags=' + flags, '--extra-ldflags=' + flags,
    ...(arch !== process.arch ? ['--enable-cross-compile'] : []),
    '--disable-autodetect', '--enable-zlib', '--enable-videotoolbox', '--enable-audiotoolbox',
    '--disable-ffplay', '--disable-doc', '--disable-network', '--disable-x86asm'
  ], build, log)
  const jobs = Math.max(1, Math.min(12, os.availableParallelism()))
  runLogged('/usr/bin/make', ['-j', String(jobs), ...names], build, log)
  for (const name of names) fs.copyFileSync(path.join(build, name), path.join(staging, 'package', name))
  fs.copyFileSync(path.join(sourceDirectory, 'COPYING.LGPLv2.1'), path.join(staging, 'package', 'COPYING.LGPLv2.1'))
}

function unpackWindows(staging, archive) {
  const top = 'ffmpeg-' + version + '-essentials_build'
  const entries = [...names.map(name => top + '/bin/' + name + '.exe'), top + '/LICENSE', top + '/README.txt']
  runLogged(process.platform === 'win32' ? 'tar.exe' : 'tar', ['-xf', archive, ...entries], staging, path.join(staging, 'unpack.log'))
  for (const entry of entries) fs.copyFileSync(path.join(staging, entry), path.join(staging, 'package', path.basename(entry)))
}

function preparedMediaTools(platform, arch, cache, source) {
  const key = [version, recipe, platform, arch].join('-')
  const directory = path.join(cache, key)
  const filenames = names.map(name => name + (platform === 'win32' ? '.exe' : ''))
  const valid = () => {
    try {
      const hashes = JSON.parse(fs.readFileSync(path.join(directory, 'TOOL-SHA256.json'), 'utf8'))
      return filenames.every(name => checksum(path.join(directory, name)) === hashes[name])
    } catch { return false }
  }
  if (valid()) return directory
  const staging = fs.mkdtempSync(path.join(cache, 'stage-'))
  const output = path.join(staging, 'package')
  fs.mkdirSync(output)
  try {
    if (platform === 'darwin') buildForMac(staging, source, arch)
    else unpackWindows(staging, verifiedArchive(windowsBuild, cache))
    fs.writeFileSync(path.join(output, 'TOOL-SHA256.json'),
      JSON.stringify(Object.fromEntries(filenames.map(name => [name, checksum(path.join(output, name))]))) + '\n')
    // Keep a successfully prepared concurrent build, if any.
    if (!valid()) {
      fs.rmSync(directory, { recursive: true, force: true })
      fs.renameSync(output, directory)
    }
    return directory
  } finally { fs.rmSync(staging, { recursive: true, force: true }) }
}

function packMediaTools(context) {
  const platform = context.electronPlatformName
  if (platform !== 'darwin' && platform !== 'win32') return
  const arch = context.arch === 3 ? 'arm64' : 'x64'
  if (platform === 'darwin' && context.arch !== 1 && context.arch !== 3) throw new Error('Unsupported media tools architecture')
  const cache = path.join(os.homedir(), '.cache', 'toushou', 'media-tools')
  fs.mkdirSync(cache, { recursive: true, mode: 0o700 })
  const source = verifiedArchive(ffmpegSource, cache)
  const prepared = preparedMediaTools(platform, arch, cache, source)
  const destination = path.join(context.packager.getResourcesDir(context.appOutDir), 'media-tools')
  fs.mkdirSync(destination, { recursive: true })
  fs.cpSync(prepared, destination, { recursive: true })
  fs.copyFileSync(source, path.join(destination, ffmpegSource.name))
  fs.copyFileSync(path.join(__dirname, 'pack-media-tools.cjs'), path.join(destination, 'build-recipe.cjs'))
  fs.writeFileSync(path.join(destination, 'SOURCES.txt'), [
    'FFmpeg and FFprobe ' + version + '. Separate native executables used for local media.',
    'FFmpeg source archive included in this directory: ' + ffmpegSource.url,
    platform === 'darwin'
      ? 'macOS: built from the included FFmpeg sources with the included build recipe (LGPL 2.1 or later).'
      : 'Windows: Gyan release build, with bundled license and build notes. ' + windowsBuild.url,
    platform === 'win32' ? 'Windows build configuration and third-party component sources: https://www.gyan.dev/ffmpeg/builds/' : '',
    'https://ffmpeg.org/legal.html',
    ''
  ].filter(Boolean).join('\n') + '\n')
}

module.exports = { packMediaTools }
