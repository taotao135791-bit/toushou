/** Existing encrypted credentials could not be safely accessed. */
export class TikTokCredentialStorageError extends Error {
  readonly code = 'tiktok-credential-storage-unavailable'
  constructor() {
    super('暂时无法读取已保存的凭据，原凭据已保留。请在连接页重试。')
    this.name = 'TikTokCredentialStorageError'
  }
}
