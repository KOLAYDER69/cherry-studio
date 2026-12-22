import type React from 'react'
import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@cherrystudio/ui'
import { createPopup, type PopupInjectedProps } from '@renderer/services/popup'
import type { CacheCleanupGroup } from '@shared/types/cacheCleanup'

import { CacheCleanupOptionList, useCacheCleanupChecklist } from './ClearCacheChecklist'

interface ClearCachePopupParams {
  onClear: (groups: CacheCleanupGroup[]) => Promise<CacheCleanupGroup[]>
}

type Props = ClearCachePopupParams & PopupInjectedProps<void>

export const ClearCachePopupContainer: React.FC<Props> = ({ open, resolve, onClear }) => {
  const { t } = useTranslation()
  const handleClose = useCallback(() => {
    resolve(undefined)
  }, [resolve])

  const {
    visibleGroups,
    selected,
    optionStates,
    cleaning,
    hasRunCleanup,
    canConfirm,
    toggleGroup,
    renderSize,
    renderTotal,
    handleConfirm,
    markInactive
  } = useCacheCleanupChecklist({
    active: open,
    onClear,
    onClearedAll: handleClose
  })

  const closePopup = useCallback(() => {
    markInactive()
    handleClose()
  }, [handleClose, markInactive])

  return (
    <Dialog open={open} onOpenChange={(next) => !next && closePopup()}>
      <DialogContent size="lg" className="gap-5">
        <DialogHeader>
          <DialogTitle>{t('settings.data.clear_cache.title')}</DialogTitle>
        </DialogHeader>

        <CacheCleanupOptionList
          className="max-h-[60vh] overflow-y-auto pr-1"
          visibleGroups={visibleGroups}
          selected={selected}
          optionStates={optionStates}
          cleaning={cleaning}
          onToggle={(group, checked) => void toggleGroup(group, checked)}
          renderSize={renderSize}
        />

        <div className="flex items-center justify-between border-t pt-4 text-sm">
          <span className="font-medium">{t('settings.data.clear_cache.selected_total')}</span>
          <span className="text-muted-foreground">{renderTotal()}</span>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={closePopup}>
            {t(cleaning || hasRunCleanup ? 'common.close' : 'common.cancel')}
          </Button>
          <Button variant="destructive" disabled={!canConfirm} loading={cleaning} onClick={() => void handleConfirm()}>
            {t('settings.data.clear_cache.button')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

const ClearCachePopup = createPopup<ClearCachePopupParams, void>(ClearCachePopupContainer)

export default ClearCachePopup
