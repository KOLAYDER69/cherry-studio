import { application } from '@application'
import { loggerService } from '@logger'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'

import { localStorageService } from './LocalStorageService'

const logger = loggerService.withContext('WorkspaceEnvironmentRetentionService')

// Twice a day matches LogRetentionService so long-running sessions catch day boundaries.
const SWEEP_INTERVAL_MS = 12 * 60 * 60 * 1000

/**
 * Periodically releases unreferenced, risk-free managed workspace environments
 * (worktrees) past the user's configured idle retention window.
 */
@Injectable('WorkspaceEnvironmentRetentionService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['PluginManagerService'])
export class WorkspaceEnvironmentRetentionService extends BaseService {
  private sweepGeneration = 0

  protected onReady(): void {
    void this.sweep()
    this.registerInterval(() => void this.sweep(), SWEEP_INTERVAL_MS)
    this.registerDisposable(
      application.get('PreferenceService').subscribeChange('data.local_storage.worktree_auto_release_days', () => {
        this.sweepGeneration += 1
        void this.sweep()
      })
    )
  }

  protected onDestroy(): void {
    this.sweepGeneration += 1
  }

  async sweep(): Promise<void> {
    const generation = ++this.sweepGeneration
    const readPolicy = () =>
      this.sweepGeneration !== generation
        ? 0
        : application.get('PreferenceService').get('data.local_storage.worktree_auto_release_days')
    const retentionDays = readPolicy()
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) return

    try {
      const result = await localStorageService.sweepExpiredEnvironments(readPolicy)
      if (result.releasedCount > 0 || result.failedCount > 0) {
        logger.info('Completed scheduled worktree environment retention sweep', { retentionDays, ...result })
      }
    } catch (error) {
      logger.error('Workspace environment retention sweep failed', error as Error)
    }
  }
}
