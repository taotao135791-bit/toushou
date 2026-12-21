import { MetaAdsTokenConnectionManager } from './integrations/meta/MetaAdsTokenConnection'

/** Process-wide Meta Marketing API token connection (token stays in Main). */
let manager: MetaAdsTokenConnectionManager | null = null

export function metaAdsTokenConnection(): MetaAdsTokenConnectionManager {
  return manager ??= new MetaAdsTokenConnectionManager()
}
