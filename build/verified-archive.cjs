const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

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

function verifiedArchive(input, cache, label) {
  const target = path.join(cache, input.name)
  if (fs.existsSync(target) && checksum(target) === input.sha256) return target
  const temp = fs.mkdtempSync(path.join(cache, 'download-'))
  try {
    const staged = path.join(temp, input.name)
    console.log('Downloading ' + label + ' dependency ' + input.name)
    const curl = process.platform === 'win32' ? 'curl.exe' : 'curl'
    execFileSync(curl, ['--disable', '--fail', '--silent', '--show-error', '--location', '--retry', '2',
      '--proto', '=https', '--proto-redir', '=https', '--connect-timeout', '20',
      '--max-time', '300', '--output', staged, input.url], { stdio: 'inherit', windowsHide: true })
    if (checksum(staged) !== input.sha256) throw new Error(label + ' SHA-256 mismatch for ' + input.name)
    fs.renameSync(staged, target)
    return target
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
}

module.exports = { checksum, verifiedArchive }
