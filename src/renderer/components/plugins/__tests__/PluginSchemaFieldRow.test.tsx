import '@testing-library/jest-dom/vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { requestMock, ipcHandlers, clearPersistMock } = vi.hoisted(() => ({
  requestMock: vi.fn(),
  ipcHandlers: new Map<string, (payload: unknown) => void>(),
  clearPersistMock: vi.fn()
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: requestMock
  },
  useIpcOn: (event: string, handler: (payload: unknown) => void) => {
    ipcHandlers.set(event, handler)
  }
}))

vi.mock('@renderer/services/plugins/uiPluginRegistry', () => ({
  clearPluginUiPersistCache: clearPersistMock,
  usePluginNamespaceTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@renderer/components/SettingsPrimitives', () => ({
  SettingDivider: () => <hr />,
  SettingGroup: ({ children, id }: { children: React.ReactNode; id?: string }) => <section id={id}>{children}</section>,
  SettingRow: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SettingRowTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SettingTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}))

import { PluginSchemaSettingsSection } from '../PluginSchemaFieldRow'

describe('PluginSchemaSettingsSection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ipcHandlers.clear()
  })

  it('reloads generation on plugin.storage_cleared and submits subsequent edits with the new generation', async () => {
    requestMock
      .mockResolvedValueOnce({ generation: 1, values: { 'worktree.branchPrefix': 'old/' } })
      .mockResolvedValueOnce({ generation: 2, values: {} })
      .mockResolvedValueOnce(undefined)

    render(
      <PluginSchemaSettingsSection
        pluginId="builtin.vcs"
        schema={[
          {
            key: 'worktree.branchPrefix',
            type: 'string',
            labelKey: 'settings.worktree.branch_prefix',
            defaultValue: 'wt/'
          }
        ]}
      />
    )

    const input = await screen.findByDisplayValue('old/')
    ipcHandlers.get('plugin.storage_cleared')?.({ pluginId: 'builtin.vcs', scope: 'data', generation: 2 })

    await waitFor(() => expect(clearPersistMock).toHaveBeenCalledWith('builtin.vcs', 'data'))
    await waitFor(() => expect(requestMock).toHaveBeenCalledTimes(2))

    fireEvent.change(input, { target: { value: 'feat/' } })
    fireEvent.blur(input)

    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith('plugin.settings.set', {
        pluginId: 'builtin.vcs',
        key: 'worktree.branchPrefix',
        value: 'feat/',
        generation: 2
      })
    )
  })
})
