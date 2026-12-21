import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getMock, subscribeChangeMock, sweepExpiredEnvironmentsMock } = vi.hoisted(() => ({
  getMock: vi.fn(),
  subscribeChangeMock: vi.fn(),
  sweepExpiredEnvironmentsMock: vi.fn()
}))

vi.mock('@application', () => ({
  application: {
    get: (name: string) => {
      if (name === 'PreferenceService') {
        return {
          get: getMock,
          subscribeChange: subscribeChangeMock
        }
      }
      throw new Error(`Unexpected service ${name}`)
    }
  }
}))

vi.mock('../LocalStorageService', () => ({
  localStorageService: {
    sweepExpiredEnvironments: sweepExpiredEnvironmentsMock
  }
}))

import { WorkspaceEnvironmentRetentionService } from '../WorkspaceEnvironmentRetentionService'

describe('WorkspaceEnvironmentRetentionService', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    getMock.mockReturnValue(0)
    subscribeChangeMock.mockReturnValue(() => {})
    sweepExpiredEnvironmentsMock.mockResolvedValue({
      releasedCount: 1,
      skippedCount: 0,
      failedCount: 0,
      freedBytes: 100
    })
  })

  it('registers interval and preference subscription on ready, and skips sweep when disabled', async () => {
    const service = new WorkspaceEnvironmentRetentionService()
    let onPreferenceChange: (() => void) | undefined
    subscribeChangeMock.mockImplementation((_key: string, cb: () => void) => {
      onPreferenceChange = cb
      return () => {}
    })

    await service._doInit()

    expect(subscribeChangeMock).toHaveBeenCalledWith(
      'data.local_storage.worktree_auto_release_days',
      expect.any(Function)
    )
    expect(sweepExpiredEnvironmentsMock).not.toHaveBeenCalled()

    getMock.mockReturnValue(30)
    onPreferenceChange?.()
    await vi.waitFor(() => expect(sweepExpiredEnvironmentsMock).toHaveBeenCalledWith(30))

    sweepExpiredEnvironmentsMock.mockClear()
    await vi.advanceTimersByTimeAsync(12 * 60 * 60 * 1000)
    expect(sweepExpiredEnvironmentsMock).toHaveBeenCalledWith(30)

    await service._doDestroy()
    vi.useRealTimers()
  })
})
