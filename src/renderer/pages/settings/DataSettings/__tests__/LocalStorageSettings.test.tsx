import '@testing-library/jest-dom/vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUiModule from '@cherrystudio/ui'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'

const { requestMock, onMock, navigateMock, getExtensionsMock, usePreferenceMock, setPreferenceMock, translateMock } =
  vi.hoisted(() => ({
    requestMock: vi.fn(),
    onMock: vi.fn<(event: string, cb: () => void) => () => void>(() => () => {}),
    navigateMock: vi.fn(),
    getExtensionsMock: vi.fn(() => []),
    usePreferenceMock: vi.fn(),
    setPreferenceMock: vi.fn(),
    translateMock: (key: string, params?: Record<string, string | number>) =>
      params ? `${key}:${JSON.stringify(params)}` : key
  }))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: translateMock
  })
}))

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigateMock
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: requestMock,
    on: onMock
  },
  useIpcOn: vi.fn()
}))

vi.mock('@data/hooks/usePreference', () => ({
  usePreference: usePreferenceMock
}))

vi.mock('@renderer/hooks/useTheme', () => ({
  useTheme: () => ({ theme: 'light' })
}))

vi.mock('@renderer/services/plugins/uiPluginRegistry', () => ({
  uiPluginRegistry: {
    getExtensions: getExtensionsMock
  },
  useUiPluginRegistrySnapshot: () => ({ version: 1 }),
  usePluginNamespaceTranslation: () => ({
    t: (key: string, params?: Record<string, string | number>) => (params ? `${key}:${JSON.stringify(params)}` : key)
  })
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof CherryStudioUiModule>()
  return {
    ...actual,
    EmptyState: ({ title, description }: { title?: string; description?: string }) => (
      <div>
        <div>{title}</div>
        <div>{description}</div>
      </div>
    ),
    SearchInput: ({
      value,
      onChange,
      placeholder,
      containerClassName
    }: {
      value?: string
      onChange?: React.ChangeEventHandler<HTMLInputElement>
      placeholder?: string
      containerClassName?: string
    }) => (
      <div className={containerClassName}>
        <input value={value} onChange={onChange} placeholder={placeholder} />
      </div>
    ),
    Skeleton: ({ className }: { className?: string }) => <div className={className} />,
    ToggleGroup: ({
      children,
      value,
      onValueChange,
      'aria-label': ariaLabel
    }: {
      children: React.ReactNode
      value?: string
      onValueChange?: (value: string) => void
      'aria-label'?: string
    }) => (
      <div role="radiogroup" aria-label={ariaLabel} data-value={value}>
        {Array.isArray(children)
          ? children.map((child: React.ReactElement<{ value?: string; onClick?: () => void }>) =>
              child && typeof child === 'object' && 'props' in child
                ? {
                    ...child,
                    props: {
                      ...child.props,
                      onClick: () => {
                        if (child.props.value) onValueChange?.(child.props.value)
                      }
                    }
                  }
                : child
            )
          : children}
      </div>
    ),
    ToggleGroupItem: ({
      children,
      onClick
    }: {
      children: React.ReactNode
      value: string
      className?: string
      onClick?: () => void
    }) => (
      <button type="button" role="radio" aria-checked={false} onClick={onClick}>
        {children}
      </button>
    )
  }
})

vi.mock('../DataSettingsSelect', () => ({
  DataSettingsSelect: ({
    label,
    value,
    onChange,
    options
  }: {
    label: string
    value: number
    onChange: (value: number) => void
    options: Array<{ value: number; label: string }>
  }) => (
    <select aria-label={label} value={String(value)} onChange={(event) => onChange(Number(event.target.value))}>
      {options.map((option) => (
        <option key={option.value} value={String(option.value)}>
          {option.label}
        </option>
      ))}
    </select>
  )
}))

vi.mock('@renderer/components/SettingsPrimitives', () => ({
  SettingDivider: () => <hr />,
  SettingGroup: ({ children, id }: { children: React.ReactNode; id?: string }) => <section id={id}>{children}</section>,
  SettingRow: ({ children, id, onClick }: { children: React.ReactNode; id?: string; onClick?: () => void }) => (
    <div id={id} onClick={onClick}>
      {children}
    </div>
  ),
  SettingRowTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SettingsPageHeader: ({ title }: { title: React.ReactNode }) => <h1>{title}</h1>,
  SettingTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}))

import LocalStorageSettings from '../LocalStorageSettings/LocalStorageSettings'

const mockOverview = {
  disk: { freeBytes: 1024 * 1024 * 1024, totalBytes: 10 * 1024 * 1024 * 1024 },
  categories: [
    { key: 'worktrees', bytes: 2048, completeness: 'complete' },
    { key: 'repos', bytes: 4096, completeness: 'complete' },
    { key: 'app_data', bytes: 1024, completeness: 'complete' },
    { key: 'local_models', bytes: 384, completeness: 'complete' },
    { key: 'dependencies', bytes: 128, completeness: 'complete' },
    { key: 'cache_logs', bytes: 256, completeness: 'complete' }
  ],
  totalBytes: 7936,
  completeness: 'complete',
  paths: {
    appDataPath: '/Users/dev/appData',
    worktreesRoot: '/Users/dev/.cherrystudio/worktrees',
    reposRoot: '/Users/dev/.cherrystudio/repos',
    homePath: '/Users/dev'
  },
  clonedRepos: [
    {
      name: 'unused-repo',
      displayPath: 'github.com/org/unused-repo',
      path: '/Users/dev/.cherrystudio/repos/github.com/org/unused-repo',
      sizeBytes: 4096,
      sizeCompleteness: 'complete',
      inUse: false,
      hasActiveCloneLock: false,
      boundWorkspaceCount: 0,
      boundEnvironmentCount: 0
    }
  ]
}

const mockSnapshot = {
  worktreesRoot: '/Users/dev/.cherrystudio/worktrees',
  environments: [
    {
      id: 'env-active',
      name: 'repo (feat/live)',
      branch: 'feat/live',
      path: '/Users/dev/.cherrystudio/worktrees/repo/live',
      pluginId: 'cherry.vcs',
      provisionerId: 'git-worktree',
      workspaceId: 'ws-1',
      workspaceName: 'cherry-studio',
      workspacePath: '/repo',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      pathStatus: 'exists',
      sizeBytes: 1024,
      sizeCompleteness: 'complete',
      inUse: true,
      claimedByWorkspace: false,
      boundSessions: [{ id: 's-1', name: 'Live session', trashed: false }],
      status: 'in_use',
      releaseAvailable: false,
      risks: [],
      releaseOptions: []
    },
    {
      id: 'env-safe',
      name: 'repo (feat/safe)',
      branch: 'feat/safe',
      path: '/Users/dev/.cherrystudio/worktrees/repo/safe',
      pluginId: 'cherry.vcs',
      provisionerId: 'git-worktree',
      workspaceId: 'ws-1',
      workspaceName: 'cherry-studio',
      workspacePath: '/repo',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      pathStatus: 'exists',
      sizeBytes: 512,
      sizeCompleteness: 'complete',
      inUse: false,
      claimedByWorkspace: false,
      boundSessions: [],
      status: 'safe',
      releaseAvailable: true,
      risks: [],
      releaseOptions: [{ id: 'deleteBranch', labelKey: 'worktree.release.delete_branch', defaultChecked: true }]
    },
    {
      id: 'env-risky',
      name: 'repo (feat/risky)',
      branch: 'feat/risky',
      path: '/Users/dev/.cherrystudio/worktrees/repo/risky',
      pluginId: 'cherry.vcs',
      provisionerId: 'git-worktree',
      workspaceId: 'ws-1',
      workspaceName: 'cherry-studio',
      workspacePath: '/repo',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      pathStatus: 'exists',
      sizeBytes: 512,
      sizeCompleteness: 'complete',
      inUse: false,
      claimedByWorkspace: false,
      boundSessions: [],
      status: 'risky',
      releaseAvailable: true,
      risks: [{ messageKey: 'worktree.risk.uncommitted', params: { count: 3 } }],
      releaseOptions: [{ id: 'deleteBranch', labelKey: 'worktree.release.delete_branch', defaultChecked: false }]
    }
  ],
  orphanDirectories: [
    {
      name: 'orphan-dir',
      path: '/Users/dev/.cherrystudio/worktrees/orphan-dir',
      sizeBytes: 256,
      sizeCompleteness: 'complete',
      updatedAt: '2026-01-01T00:00:00.000Z'
    }
  ]
}

describe('LocalStorageSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    usePreferenceMock.mockReturnValue([0, setPreferenceMock])
    vi.stubGlobal('indexedDB', { databases: vi.fn().mockResolvedValue([]) })
    localStorage.clear()
    requestMock.mockImplementation((route: string, input?: { groups?: string[] }) => {
      if (route === 'app.local_storage.inspect_overview') return Promise.resolve(mockOverview)
      if (route === 'app.local_storage.list_environments') return Promise.resolve(mockSnapshot)
      if (route === 'app.local_storage.clean_safe_environments') {
        return Promise.resolve({ releasedCount: 1, failedCount: 0, freedBytes: 512 })
      }
      if (route === 'app.cache_cleanup.inspect') {
        const group = input?.groups?.[0] ?? 'normal_cache'
        const bytesMap: Record<string, number> = {
          normal_cache: 1024,
          site_data: 512,
          orphaned_data: 0,
          logs: 256,
          legacy_v1: 100
        }
        return Promise.resolve({
          results: [
            {
              group,
              size: { bytes: bytesMap[group] ?? 0, accuracy: 'estimated', completeness: 'complete' }
            }
          ]
        })
      }
      if (route === 'agent.workspace.environment.inspect_release') {
        return Promise.resolve({
          available: true,
          inUse: false,
          pluginId: 'cherry.vcs',
          risks: [{ messageKey: 'worktree.risk.uncommitted', params: { count: 3 } }],
          options: [{ id: 'deleteBranch', labelKey: 'worktree.release.delete_branch', defaultChecked: false }]
        })
      }
      return Promise.resolve(undefined)
    })
  })

  it('renders overview by default, navigates to the worktrees sub-page, filters environments, and returns', async () => {
    render(<LocalStorageSettings />)
    const overviewSection = document.getElementById('setting-data-local-storage-overview')!
    await waitFor(() =>
      expect(within(overviewSection).getByText('settings.data.local_storage.overview.worktrees')).toBeInTheDocument()
    )
    expect(screen.queryByText('feat/live')).not.toBeInTheDocument()

    fireEvent.click(within(overviewSection).getByText('settings.data.local_storage.overview.worktrees'))
    await waitFor(() => expect(screen.getByText('feat/live')).toBeInTheDocument())

    const activeRow = screen.getByTestId('local-storage-env-env-active')
    expect(activeRow.querySelector('button[disabled]')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('radio', { name: /settings\.data\.local_storage\.filter\.orphan/ }))
    expect(screen.queryByText('feat/live')).not.toBeInTheDocument()
    expect(screen.getByText('orphan-dir')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'common.back' }))
    await waitFor(() =>
      expect(screen.getByText('settings.data.clear_cache.options.normal_cache.title')).toBeInTheDocument()
    )
    expect(screen.queryByText('orphan-dir')).not.toBeInTheDocument()
    expect(screen.queryByText('settings.data.local_storage.overview.cache_logs')).not.toBeInTheDocument()
    const overview = document.getElementById('setting-data-local-storage-overview')!
    expect(overview.querySelector('#setting-data-local-storage-clear-cache')).not.toBeNull()
    expect(overview.querySelector('[title^="settings.dependencies.localModels.title:"]')).not.toBeNull()
    expect(overview.querySelector('[title^="settings.dependencies.title:"]')).not.toBeNull()
    expect(overview.querySelector('[title^="settings.data.clear_cache.options.normal_cache.title:"]')).not.toBeNull()
    expect(overview.querySelector('[title^="settings.data.clear_cache.options.logs.title:"]')).not.toBeNull()
  })

  it('runs clean safe batch action through IPC', async () => {
    render(<LocalStorageSettings view="worktrees" />)
    await waitFor(() => expect(screen.getByText('feat/safe')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: /settings\.data\.local_storage\.action\.clean_safe/ }))
    await waitFor(() => expect(requestMock).toHaveBeenCalledWith('app.local_storage.clean_safe_environments'))
  })

  it('opens release modal for risky environment and force releases after confirmation', async () => {
    render(<LocalStorageSettings view="worktrees" />)
    await waitFor(() => expect(screen.getByText('feat/risky')).toBeInTheDocument())

    const riskyRow = screen.getByTestId('local-storage-env-env-risky')
    const releaseBtn = Array.from(riskyRow.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'settings.data.local_storage.action.release'
    )!
    fireEvent.click(releaseBtn)

    await waitFor(() => expect(screen.getByText('settings.data.local_storage.modal.risks_heading')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'settings.data.local_storage.modal.confirm_force_delete' }))

    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith('agent.workspace.environment.release', {
        environmentId: 'env-risky',
        keepFiles: false,
        force: true,
        options: { deleteBranch: false },
        confirmedRisks: [{ messageKey: 'worktree.risk.uncommitted', params: { count: 3 } }]
      })
    )
  })

  it('renders plugin settings contributed through localStorageSettingsSlot', async () => {
    getExtensionsMock.mockReturnValueOnce([
      {
        pluginId: 'cherry.vcs',
        contribution: {
          id: 'worktree-settings',
          titleKey: 'settings.section.worktree',
          schema: [
            {
              key: 'worktree.rootDir',
              type: 'string',
              inputKind: 'directory',
              labelKey: 'settings.worktree.root_dir.label',
              defaultValue: ''
            }
          ]
        }
      }
    ] as never)
    requestMock.mockImplementation((route: string) => {
      if (route === 'app.local_storage.inspect_overview') return Promise.resolve(mockOverview)
      if (route === 'app.local_storage.list_environments') return Promise.resolve(mockSnapshot)
      if (route === 'plugin.settings.get') return Promise.resolve({ generation: 1, values: {} })
      return Promise.resolve(undefined)
    })

    render(<LocalStorageSettings view="worktrees" />)
    await waitFor(() => expect(screen.getByText('settings.section.worktree')).toBeInTheDocument())
    expect(screen.getByText('settings.worktree.root_dir.label')).toBeInTheDocument()
  })

  it('renders auto-release retention select and updates preference value', async () => {
    render(<LocalStorageSettings view="worktrees" />)
    await waitFor(() =>
      expect(screen.getByLabelText('settings.data.local_storage.auto_release.label')).toBeInTheDocument()
    )

    const select = screen.getByLabelText('settings.data.local_storage.auto_release.label')
    expect(select).toHaveValue('0')
    expect(screen.getByRole('option', { name: 'settings.data.local_storage.auto_release.off' })).toBeInTheDocument()

    fireEvent.change(select, { target: { value: '14' } })
    expect(setPreferenceMock).toHaveBeenCalledWith(14)
  })

  it('clears individual cache rows and guards legacy_v1 retry marker failures', async () => {
    const warningSpy = vi.spyOn(toast, 'warning').mockImplementation(() => '')
    const confirmSpy = vi.spyOn(popup, 'confirm').mockResolvedValueOnce(true)

    try {
      render(<LocalStorageSettings />)
      const normalRow = await waitFor(() => {
        const el = screen.getByTestId('local-storage-cache-normal_cache')
        expect(within(el).queryByText('settings.data.clear_cache.calculating')).not.toBeInTheDocument()
        return el
      })
      const orphanedRow = screen.getByTestId('local-storage-cache-orphaned_data')
      expect(within(orphanedRow).getByRole('button', { name: 'common.clear' })).toBeDisabled()

      const overviewCallsBefore = requestMock.mock.calls.filter(
        ([route]) => route === 'app.local_storage.inspect_overview'
      ).length

      const previousImpl = requestMock.getMockImplementation()!
      requestMock.mockImplementation((route: string, input?: { groups?: string[] }) => {
        if (route === 'app.cache_cleanup.run') {
          return Promise.resolve({ results: [{ group: 'normal_cache', status: 'cleared' }] })
        }
        return previousImpl(route, input)
      })

      fireEvent.click(within(normalRow).getByRole('button', { name: 'common.clear' }))
      await waitFor(() =>
        expect(requestMock).toHaveBeenCalledWith('app.cache_cleanup.run', { groups: ['normal_cache'] })
      )
      await waitFor(() => {
        const overviewCallsAfter = requestMock.mock.calls.filter(
          ([route]) => route === 'app.local_storage.inspect_overview'
        ).length
        expect(overviewCallsAfter).toBe(overviewCallsBefore + 1)
      })

      requestMock.mockClear()
      const legacyRow = await waitFor(() => {
        const el = screen.getByTestId('local-storage-cache-legacy_v1')
        expect(within(el).getByRole('button', { name: 'common.clear' })).toBeEnabled()
        return el
      })
      vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
        throw new DOMException('quota exceeded', 'QuotaExceededError')
      })

      fireEvent.click(within(legacyRow).getByRole('button', { name: 'common.clear' }))
      await waitFor(() =>
        expect(confirmSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            title: 'settings.data.clear_cache.legacy_delete_warning.title',
            okText: 'settings.data.clear_cache.legacy_delete_warning.confirm'
          })
        )
      )
      await waitFor(() => expect(warningSpy).toHaveBeenCalledWith('settings.data.clear_cache.partial_success'))
      expect(requestMock).not.toHaveBeenCalledWith('app.cache_cleanup.run', expect.anything())
    } finally {
      warningSpy.mockRestore()
      confirmSpy.mockRestore()
    }
  })

  it('re-enables cache Clear buttons when cleanup resolves after switching to worktrees subview and back', async () => {
    let finishCleanup!: (value: { results: Array<{ group: string; status: string }> }) => void
    const previousImpl = requestMock.getMockImplementation()!
    requestMock.mockImplementation((route: string, input?: { groups?: string[] }) => {
      if (route === 'app.cache_cleanup.run') {
        return new Promise((resolve) => {
          finishCleanup = resolve
        })
      }
      return previousImpl(route, input)
    })

    render(<LocalStorageSettings />)
    const normalRow = await waitFor(() => {
      const el = screen.getByTestId('local-storage-cache-normal_cache')
      expect(within(el).getByRole('button', { name: 'common.clear' })).toBeEnabled()
      return el
    })

    fireEvent.click(within(normalRow).getByRole('button', { name: 'common.clear' }))
    await waitFor(() => expect(within(normalRow).getByRole('button', { name: 'common.clear' })).toBeDisabled())

    fireEvent.click(screen.getByText('settings.data.local_storage.overview.worktrees'))
    await waitFor(() => expect(screen.getByText('feat/live')).toBeInTheDocument())

    finishCleanup({ results: [{ group: 'normal_cache', status: 'cleared' }] })
    // Settle the async cleanup continuation while the worktrees subview stays active before navigating back.
    await waitFor(() => expect(requestMock).toHaveBeenCalledWith('app.local_storage.inspect_overview'))
    await new Promise((resolve) => setTimeout(resolve, 0))

    fireEvent.click(screen.getByRole('button', { name: 'common.back' }))
    await waitFor(() => {
      const row = screen.getByTestId('local-storage-cache-normal_cache')
      expect(within(row).getByRole('button', { name: 'common.clear' })).toBeEnabled()
    })
  })

  it('refreshes storage snapshot on app.local_storage.changed for detached releases', async () => {
    const listeners = new Map<string, () => void>()
    onMock.mockImplementation((event: string, cb: () => void) => {
      listeners.set(event, cb)
      return () => {
        listeners.delete(event)
      }
    })

    render(<LocalStorageSettings />)
    await waitFor(() => expect(requestMock).toHaveBeenCalledWith('app.local_storage.inspect_overview'))
    const callsBefore = requestMock.mock.calls.filter(
      ([route]) => route === 'app.local_storage.inspect_overview'
    ).length

    listeners.get('app.local_storage.changed')?.()
    await waitFor(() => {
      const callsAfter = requestMock.mock.calls.filter(
        ([route]) => route === 'app.local_storage.inspect_overview'
      ).length
      expect(callsAfter).toBe(callsBefore + 1)
    })
  })

  it('keeps missing-environment record cleanup strictly record-only even if inspect_release reports available', async () => {
    const missingEnv = {
      ...mockSnapshot.environments[1],
      id: 'env-missing',
      name: 'missing',
      branch: 'feat/missing',
      pathStatus: 'missing' as const,
      status: 'missing' as const
    }
    const previousImpl = requestMock.getMockImplementation()!
    requestMock.mockImplementation((route: string, input?: unknown) => {
      if (route === 'app.local_storage.list_environments') {
        return Promise.resolve({ ...mockSnapshot, environments: [missingEnv], orphanDirectories: [] })
      }
      return previousImpl(route, input)
    })

    render(<LocalStorageSettings view="worktrees" />)
    const missingRow = await waitFor(() => screen.getByTestId('local-storage-env-env-missing'))
    fireEvent.click(within(missingRow).getByRole('button', { name: 'settings.data.local_storage.action.clean_record' }))

    await waitFor(() => expect(screen.getByText('settings.data.local_storage.modal.missing_title')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'settings.data.local_storage.modal.confirm_missing' }))

    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith('agent.workspace.environment.release', {
        environmentId: 'env-missing',
        keepFiles: true,
        force: false,
        options: {}
      })
    )
    expect(requestMock).not.toHaveBeenCalledWith('agent.workspace.environment.inspect_release', expect.anything())
  })

  it('keeps overview fallback total while any cache inspection group is still pending', async () => {
    let resolveLogs!: (value: unknown) => void
    const previousImpl = requestMock.getMockImplementation()!
    requestMock.mockImplementation((route: string, input?: { groups?: string[] }) => {
      if (route === 'app.cache_cleanup.inspect' && input?.groups?.includes('logs')) {
        return new Promise((resolve) => {
          resolveLogs = resolve
        })
      }
      return previousImpl(route, input)
    })

    render(<LocalStorageSettings />)
    await waitFor(() => {
      const normalRow = screen.getByTestId('local-storage-cache-normal_cache')
      expect(within(normalRow).queryByText('settings.data.clear_cache.calculating')).not.toBeInTheDocument()
    })
    const overviewSection = document.getElementById('setting-data-local-storage-overview')!
    // mockOverview.totalBytes is 7936 B = 7.8 KB (fallback retained until logs settles too).
    expect(overviewSection.textContent).toContain('7.8 KB')

    resolveLogs({
      results: [{ group: 'logs', size: { bytes: 1024, accuracy: 'exact', completeness: 'complete' } }]
    })
    await waitFor(() => {
      const logsRow = screen.getByTestId('local-storage-cache-logs')
      expect(within(logsRow).queryByText('settings.data.clear_cache.calculating')).not.toBeInTheDocument()
    })
  })

  it('prefers non-overlapping overview.cacheGroups over raw app.cache_cleanup.inspect bytes', async () => {
    const previousImpl = requestMock.getMockImplementation()!
    requestMock.mockImplementation((route: string, input?: unknown) => {
      if (route === 'app.local_storage.inspect_overview') {
        return Promise.resolve({
          ...mockOverview,
          cacheGroups: [
            { group: 'normal_cache', size: { bytes: 200, accuracy: 'estimated', completeness: 'complete' } },
            { group: 'site_data', size: { bytes: 0, accuracy: 'estimated', completeness: 'complete' } },
            { group: 'orphaned_data', size: { bytes: 0, accuracy: 'exact', completeness: 'complete' } },
            { group: 'logs', size: { bytes: 0, accuracy: 'exact', completeness: 'complete' } },
            { group: 'legacy_v1', size: { bytes: 0, accuracy: 'estimated', completeness: 'complete' } }
          ]
        })
      }
      return previousImpl(route, input)
    })

    render(<LocalStorageSettings />)
    await waitFor(() => {
      const normalRow = screen.getByTestId('local-storage-cache-normal_cache')
      expect(normalRow.textContent).toContain('200 B')
    })
    const overviewSection = document.getElementById('setting-data-local-storage-overview')!
    expect(
      overviewSection.querySelector('[title="settings.data.clear_cache.options.normal_cache.title: 200 B"]')
    ).not.toBeNull()
  })
})
