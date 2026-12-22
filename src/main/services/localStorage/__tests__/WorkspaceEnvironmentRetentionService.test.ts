import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { getMock, subscribeChangeMock, listUnreferencedMock, inspectReleaseMock, releaseMock } = vi.hoisted(() => ({
  getMock: vi.fn(),
  subscribeChangeMock: vi.fn(),
  listUnreferencedMock: vi.fn(),
  inspectReleaseMock: vi.fn(),
  releaseMock: vi.fn()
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

vi.mock('@data/services/AgentWorkspaceEnvironmentService', () => ({
  agentWorkspaceEnvironmentService: {
    listUnreferenced: listUnreferencedMock
  }
}))

vi.mock('@main/ai/agents/WorkspaceEnvironmentService', () => ({
  workspaceEnvironmentService: {
    inspectRelease: inspectReleaseMock,
    release: releaseMock
  }
}))

import { BaseService } from '@main/core/lifecycle'

import { localStorageService } from '../LocalStorageService'
import { WorkspaceEnvironmentRetentionService } from '../WorkspaceEnvironmentRetentionService'

describe('WorkspaceEnvironmentRetentionService', () => {
  let rootDir: string

  beforeEach(async () => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    BaseService.resetInstances()
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-retention-'))
    getMock.mockReturnValue(0)
    subscribeChangeMock.mockReturnValue(() => {})
    listUnreferencedMock.mockReturnValue([])
    inspectReleaseMock.mockResolvedValue({
      available: true,
      inUse: false,
      pluginId: 'builtin.vcs',
      risks: [],
      options: []
    })
    releaseMock.mockResolvedValue(undefined)
  })

  afterEach(async () => {
    vi.useRealTimers()
    await fs.rm(rootDir, { recursive: true, force: true })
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
    expect(listUnreferencedMock).not.toHaveBeenCalled()

    getMock.mockReturnValue(30)
    onPreferenceChange?.()
    await vi.waitFor(() => expect(listUnreferencedMock).toHaveBeenCalledTimes(1))

    listUnreferencedMock.mockClear()
    await vi.advanceTimersByTimeAsync(12 * 60 * 60 * 1000)
    expect(listUnreferencedMock).toHaveBeenCalledTimes(1)

    await service._doDestroy()
  })

  it('invalidates a queued sweep when auto-release is turned off while waiting for cleanupMutex', async () => {
    const envDir = path.join(rootDir, 'expired-wt')
    const oldDate = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000)
    await fs.mkdir(envDir, { recursive: true })
    await fs.writeFile(path.join(envDir, 'file.txt'), 'old')
    await fs.utimes(path.join(envDir, 'file.txt'), oldDate, oldDate)
    await fs.utimes(envDir, oldDate, oldDate)

    listUnreferencedMock.mockReturnValue([
      { id: 'env-1', path: envDir, createdAt: oldDate.toISOString(), updatedAt: oldDate.toISOString() }
    ])

    let onPreferenceChange: (() => void) | undefined
    subscribeChangeMock.mockImplementation((_key: string, cb: () => void) => {
      onPreferenceChange = cb
      return () => {}
    })

    const service = new WorkspaceEnvironmentRetentionService()
    await service._doInit()

    // Hold cleanupMutex via an in-flight cleanSafeEnvironments call so the sweep queues behind it.
    let releaseBlocker!: () => void
    const blocker = new Promise<void>((resolve) => {
      releaseBlocker = resolve
    })
    inspectReleaseMock.mockImplementationOnce(async () => {
      await blocker
      return { available: true, inUse: false, pluginId: 'builtin.vcs', risks: [], options: [] }
    })

    const manualCleanup = localStorageService.cleanSafeEnvironments()
    await vi.waitFor(() => expect(inspectReleaseMock).toHaveBeenCalledTimes(1))

    getMock.mockReturnValue(30)
    const queuedSweep = service.sweep()

    // User turns auto-release Off before the mutex is released.
    getMock.mockReturnValue(0)
    onPreferenceChange?.()

    // Even skip the manual blocker releasing `env-1` by checking inspectRelease returning unavailable for manual.
    releaseBlocker()
    await Promise.all([manualCleanup, queuedSweep])

    // Only the manual cleanup ran; the invalidated queued sweep never queried listUnreferenced again.
    expect(listUnreferencedMock).toHaveBeenCalledTimes(1)
    await service._doDestroy()
  })
})
