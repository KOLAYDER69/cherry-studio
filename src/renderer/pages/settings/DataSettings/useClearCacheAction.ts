import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'

import ClearCachePopup from './ClearCachePopup'
import {
  beginLegacyV1Cleanup,
  clearLegacyV1BrowserData,
  finalizeLegacyV1Cleanup,
  mergeLegacyV1CleanupResults
} from './legacyV1BrowserData'

const logger = loggerService.withContext('useClearCacheAction')

export function useClearCacheAction({ onComplete }: { onComplete?: () => void } = {}) {
  const { t } = useTranslation()
  const [clearingCache, setClearingCache] = useState(false)

  const handleClearCache = useCallback(() => {
    if (clearingCache) return

    void ClearCachePopup.show({
      onClear: async (groups) => {
        setClearingCache(true)
        try {
          const legacyRequested = groups.includes('legacy_v1')
          const legacyMarkerReady = !legacyRequested || beginLegacyV1Cleanup()
          const runnableGroups = legacyMarkerReady ? groups : groups.filter((group) => group !== 'legacy_v1')
          const mainResult =
            runnableGroups.length > 0
              ? await ipcApi.request('app.cache_cleanup.run', { groups: runnableGroups })
              : { results: [] }
          const results = [...mainResult.results]

          if (legacyRequested && legacyMarkerReady) {
            const legacyIndex = results.findIndex(({ group }) => group === 'legacy_v1')
            const mainLegacyResult = results[legacyIndex]
            if (mainLegacyResult) {
              try {
                results[legacyIndex] = finalizeLegacyV1Cleanup(
                  mergeLegacyV1CleanupResults(
                    mainLegacyResult,
                    await clearLegacyV1BrowserData(() =>
                      toast.warning(t('settings.data.clear_cache.waiting_for_legacy_database'))
                    )
                  )
                )
              } catch (error) {
                logger.error('Legacy browser data cleanup failed', error as Error)
                results[legacyIndex] = { group: 'legacy_v1', status: 'failed' }
              }
            }
          } else if (legacyRequested) {
            results.push({ group: 'legacy_v1', status: 'failed' })
          }

          const remaining = groups.filter(
            (group) =>
              !results.some((result) => result.group === group && ['cleared', 'not_found'].includes(result.status))
          )
          if (remaining.length > 0) {
            toast.warning(t('settings.data.clear_cache.partial_success'))
          } else {
            toast.success(t('settings.data.clear_cache.success'))
          }
          return remaining
        } catch (error) {
          logger.error('Cache cleanup failed', error as Error)
          toast.error(t('settings.data.clear_cache.error'))
          return groups
        } finally {
          setClearingCache(false)
          onComplete?.()
        }
      }
    })
  }, [clearingCache, onComplete, t])

  return { clearingCache, handleClearCache }
}
